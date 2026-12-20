import functools
import pprint
import re
import uuid
from dataclasses import dataclass, field
from graphlib import TopologicalSorter
from typing import Any

import alembic.operations.ops as alembicops
import sqlalchemy as sa
from alembic.autogenerate import comparators
from alembic.autogenerate.api import AutogenContext
from alembic.operations import MigrateOperation, Operations
from alembic.util import DispatchPriority, PriorityDispatchResult
from sqlalchemy.dialects import postgresql
from sqlalchemy.engine import reflection
from sqlalchemy.sql.elements import TextClause

from auto_schema.clause_text import compile_index_predicate, literal_sql_dialect, normalize_clause_text
from auto_schema.postgresql_parser import column_name_at_position, type_name_at_position
from auto_schema.extension_types import ExtensionType, operator_class_matches, resolve_extension_type
from auto_schema.schema_item import CustomSQLAlchemyType, FullTextIndex

from . import ops
from .ops import normalize_db_extension as _normalize_db_extension
from . import migration_ordering
from . import postgresql_dependencies


def _is_ent_provisioned(extension: dict[str, Any]) -> bool:
    return extension["provisioned_by"] == "ent"


def _get_metadata_extensions(metadata: sa.MetaData) -> list[dict[str, Any]]:
    metadata_extensions = metadata.info.get("db_extensions", {})
    extensions = metadata_extensions.get("public", [])
    if not isinstance(extensions, list):
        raise ValueError("db_extensions['public'] needs to be a list")
    return [_normalize_db_extension(extension) for extension in extensions]


def _get_db_extensions(connection) -> dict[str, dict[str, Any]]:
    rows = connection.execute(
        sa.text(
            """
            SELECT
                ext.extname AS name,
                ext.extversion AS version,
                ns.nspname AS install_schema
            FROM pg_catalog.pg_extension AS ext
            JOIN pg_catalog.pg_namespace AS ns
                ON ns.oid = ext.extnamespace
            """
        )
    )
    return {
        row.name: row._asdict()
        for row in rows
    }


def _get_extension_ops(
    metadata_extensions: list[dict[str, Any]],
    db_extensions: dict[str, dict[str, Any]],
) -> list[ops.MigrateOpInterface]:
    extension_ops = []
    for extension in metadata_extensions:
        name = extension["name"]
        ent_provisioned = _is_ent_provisioned(extension)
        db_extension = db_extensions.get(name.lower())
        version = extension.get("version")
        install_schema = extension.get("install_schema")
        if db_extension is None:
            if not ent_provisioned:
                raise ValueError(
                    f'required externally provisioned db extension "{name}" is not installed'
                )
            extension_ops.append(
                ops.CreateExtensionOp(extension)
            )
            continue

        if version is not None and db_extension.get("version") != version:
            if not ent_provisioned:
                raise ValueError(
                    f'externally provisioned db extension "{name}" is installed at version '
                    f'"{db_extension.get("version")}" but schema requires "{version}"'
                )
            extension_ops.append(
                ops.UpdateExtensionOp(
                    name,
                    db_extension.get("version"),
                    version,
                )
            )

        if install_schema is not None and db_extension.get("install_schema") != install_schema:
            if not ent_provisioned:
                raise ValueError(
                    f'externally provisioned db extension "{name}" is installed in schema '
                    f'"{db_extension.get("install_schema")}" but schema requires '
                    f'"{install_schema}"'
                )
            extension_ops.append(
                ops.SetExtensionSchemaOp(
                    name,
                    db_extension.get("install_schema"),
                    install_schema,
                )
            )

    return extension_ops


@dataclass
class _PendingEnumChanges:
    new_types: set[tuple[str, str]] = field(default_factory=set)
    search_path: tuple[str, ...] = ()
    database_name: str | None = None
    standard_conforming_strings: bool = True
    backslash_quote: bool = True
    new_values: dict[int, tuple[postgresql.ENUM, set[str]]] = field(default_factory=dict)
    label_errors: set[tuple[str, str, str]] | None = None


@dataclass
class _PendingSchemaChanges:
    extension_types: dict[str, ExtensionType | None] = field(default_factory=dict)
    extension_ops: list[ops.MigrateOpInterface] | None = None
    enum_changes: _PendingEnumChanges | None = None
    enum_schemas: tuple[str | None, ...] = (None,)


def _pending_schema_changes(autogen_context):
    # AutogenContext is created for each produce_migrations/revision comparison,
    # even when a Runner, MigrationContext, or connection is reused after upgrade.
    # Never store catalog state on those longer-lived objects or on metadata.
    if not hasattr(autogen_context, '_ent_pending_schema_changes'):
        autogen_context._ent_pending_schema_changes = _PendingSchemaChanges()
    return autogen_context._ent_pending_schema_changes


@comparators.dispatch_for('schema', priority=DispatchPriority.FIRST)
def _record_enum_migration_schemas(autogen_context, upgrade_ops, schemas):
    # Enum emission below targets each comparison schema, not enum.type.schema.
    # Capture those actual targets before table/index predicate comparison runs.
    _pending_schema_changes(autogen_context).enum_schemas = tuple(schemas)


def _get_pending_extension_ops(autogen_context):
    pending = _pending_schema_changes(autogen_context)
    if pending.extension_ops is None:
        pending.extension_ops = _plan_extension_ops(autogen_context)
    return pending.extension_ops


@dataclass
class _SquashExtensions:
    creates: set[str]
    operations: list[ops.CreateExtensionOp]


def plan_squash_extensions(connection, metadata, creates):
    if not creates:
        return None
    # Validate the fresh installation and its prerequisites before a numbered
    # squash can downgrade the database or remove any revision files.
    operations = _plan_snapshot_extension_ops(
        connection, _get_metadata_extensions(metadata), _get_db_extensions(connection),
    )
    return _SquashExtensions(creates, operations)


def _plan_extension_ops(autogen_context):
    if autogen_context.metadata is None:
        return []
    metadata_extensions = _get_metadata_extensions(autogen_context.metadata)
    if len(metadata_extensions) == 0:
        return []

    dialect = _dialect_name(autogen_context)
    if dialect != "postgresql":
        raise ValueError("db extensions are only supported for postgres")

    db_extensions = _get_db_extensions(autogen_context.connection)
    if autogen_context.opts.get("ent_schema_sql"):
        return _plan_snapshot_extension_ops(
            autogen_context.connection, metadata_extensions, db_extensions
        )
    if schema := autogen_context.opts.get("ent_dev_schema"):
        validate_shared_extensions(metadata_extensions, db_extensions, schema)
        return []
    installed = {name.lower(): ext for name, ext in db_extensions.items()}
    if plan := autogen_context.opts.get("ent_squash_extensions"):
        # An installation may survive downgrade but be absent on fresh replay.
        setup = [
            op for op in plan.operations
            if op.extension["name"].lower() in plan.creates or op.extension["name"].lower() not in installed
        ]
        existing = [ext for ext in metadata_extensions if ext["name"].lower() in installed]
        return setup + _get_extension_ops(existing, installed)
    return _get_extension_ops(metadata_extensions, installed)


def validate_shared_extensions(extensions, installed, schema):
    # The database owner may manage the extension through Ent. From a
    # branch's point of view every such installation is external.
    for extension in extensions:
        name = extension["name"]
        actual = _snapshot_extension_name(name, installed)
        if actual is None:
            raise ValueError(
                f'db extension "{name}" is not installed. Provision it at database scope before upgrading a branch'
            )
        if installed[actual]["install_schema"] == schema:
            raise ValueError(f'db extension "{name}" cannot belong to dev schema "{schema}"')
        _get_extension_ops(
            [dict(extension, provisioned_by="external")],
            {name.lower(): installed[actual]},
        )


def _snapshot_extension_name(declared, names):
    if declared in names:
        return declared
    matches = [name for name in names if name.lower() == declared.lower()]
    if len(matches) > 1:
        raise ValueError(f'ambiguous db extension "{declared}": use its exact catalog spelling')
    return matches[0] if matches else None


def _check_snapshot_installation_prerequisites(connection, name, version, requires):
    # The catalogs expose update paths but not which versions have direct install
    # scripts. Do not reproduce PostgreSQL's private start-version selection.
    # Instead prove that the target prerequisites cover every installable version
    # that can lead to it, including all possible intermediate steps. Versions
    # with no path to the target are irrelevant. Reject rather than invent extra
    # ordering constraints if the public metadata cannot establish this invariant.
    predecessors = connection.execute(sa.text("""
        SELECT v.version, v.requires
        FROM pg_catalog.pg_extension_update_paths(:name) p
        JOIN pg_catalog.pg_available_extension_versions v
          ON v.name = :name AND v.version = p.source
        WHERE p.target = :version AND p.path IS NOT NULL
        ORDER BY v.version
    """), {"name": name, "version": version})
    for predecessor, predecessor_requires in predecessors:
        additional = set(predecessor_requires or ()) - set(requires)
        if additional:
            raise ValueError(
                f'cannot verify installation prerequisites for db extension "{name}" '
                f'version "{version}": version "{predecessor}" can lead to it and '
                f'requires {", ".join(sorted(additional))}, absent from the target prerequisites; '
                'PostgreSQL does not expose the starting install version. '
                'Use --progressive_sql with a verified migration installation order, '
                'or an extension package/version whose target prerequisites cover its installation paths'
            )


def _plan_snapshot_extension_ops(connection, extensions, installed):
    # External declarations use the ordinary installation, version and schema checks.
    external = [ext for ext in extensions if not _is_ent_provisioned(ext)]
    provided = set()
    for ext in external:
        name = _snapshot_extension_name(ext["name"], installed)
        existing = {ext["name"].lower(): installed[name]} if name else {}
        _get_extension_ops([ext], existing)
        provided.add(name)
    managed = [ext for ext in extensions if _is_ent_provisioned(ext)]
    if not managed:
        return []

    # Fold catalog names in Python just as we do for installed extensions.
    # PostgreSQL lower(text) depends on the comparison database's locale.
    rows = connection.execute(sa.text("""
        SELECT a.name, a.default_version, v.version, v.requires
        FROM pg_catalog.pg_available_extensions a
        LEFT JOIN pg_catalog.pg_available_extension_versions v
          ON v.name = a.name
         AND (v.version = a.default_version OR v.version = ANY(CAST(:versions AS text[])))
    """), {"versions": [ext["version"] for ext in managed if ext["version"]]})
    catalog = {}
    version_requires = {}
    for actual, default_version, version, requires in rows:
        catalog[actual] = default_version
        if version is not None:
            # A present version with NULL requires has no prerequisites. A
            # missing version row has unknown prerequisites and must fail below.
            version_requires[actual, version] = requires or ()

    resolved = {}
    for ext in managed:
        declared = ext["name"]
        # A declaration already resolved to an installed extension must retain
        # that exact identity, even if a differently cased package is available.
        name = (_snapshot_extension_name(declared, installed)
                or _snapshot_extension_name(declared, catalog) or declared)
        if name not in catalog:
            version_hint = f' providing version "{ext["version"]}"' if ext["version"] else ""
            raise ValueError(
                f'cannot generate schema.sql: db extension "{name}" is not available '
                'on the comparison PostgreSQL instance; '
                f'install its extension package{version_hint} on that instance'
            )
        version = ext["version"] or catalog[name]
        if (name, version) not in version_requires:
            version_label = f'version "{version}"' if version is not None else "default version"
            raise ValueError(
                f'cannot generate schema.sql: dependency metadata for db extension "{name}" '
                f'{version_label} is not available on the comparison PostgreSQL instance; '
                'install an extension package providing that version on that instance'
            )
        # A comparison default is useful for preflight, but only declarations
        # constrain the version on a different server.
        resolved[name] = {**ext, "name": name}
    provided.update(resolved)

    # Register all nodes before their edges to keep ordering deterministic.
    dependencies = TopologicalSorter({name: () for name in resolved})
    for name, ext in resolved.items():
        version = ext["version"] or catalog[name]
        requires = version_requires[name, version]
        _check_snapshot_installation_prerequisites(connection, name, version, requires)
        for dep in requires:
            if dep not in provided:
                conflicts = sorted(candidate for candidate in provided if candidate.lower() == dep.lower())
                if conflicts:
                    raise ValueError(
                        f'cannot generate schema.sql: db extension "{name}" requires exact db extension '
                        f'"{dep}", but declarations resolve to {", ".join(conflicts)}; '
                        'declare the exact prerequisite and use a matching comparison baseline'
                    )
        dependencies.add(name, *(dep for dep in requires if dep in resolved))
    return [ops.CreateExtensionOp(resolved[name]) for name in dependencies.static_order()]


@comparators.dispatch_for("schema")
def compare_extensions(autogen_context, upgrade_ops, schemas):
    extension_ops = _get_pending_extension_ops(autogen_context)
    if len(extension_ops) == 0:
        return

    upgrade_ops.ops.extend(extension_ops)


@comparators.dispatch_for("schema", priority=DispatchPriority.LAST)
def compare_edges(autogen_context, upgrade_ops, schemas):
    db_edges = {}

    for sch in schemas:

        # so first check if the table exists. if it doesn't, nothing to do here
        # TODO not using schema here either
        # https://github.com/lolopinto/ent/issues/123
        if not _table_exists(autogen_context):
            continue

        existing_edges = {}

        # get existing edges from db
        query = "SELECT * FROM assoc_edge_config"
        for row in autogen_context.connection.execute(sa.text(query)):
            edge = row._asdict()
            existing_edges[edge['edge_name']] = edge

        db_edges[_get_schema_key(sch)] = existing_edges

    metadata_edges = autogen_context.metadata.info.setdefault("edges", {})
    edge_ops = []

    # edges in metadata, but not in db, new edges that need to be added
    _process_edges(
        metadata_edges,
        db_edges,
        edge_ops,
        ops.AddEdgesOp,
        _meta_to_db_edge_mismatch,
    )

    # edges in db, but not in metadata, edges that need to be dropped
    _process_edges(
        db_edges,
        metadata_edges,
        edge_ops,
        ops.RemoveEdgesOp,
    )

    upgrade_ops.ops.extend(edge_ops)


def _edges_equal(edge1, edge2):
    fields = [
        'edge_name',
        'edge_type',
        'edge_table',
        'inverse_edge_type'
    ]
    if not all(str(edge1.get(f, None)) == str(edge2.get(f, None)) for f in fields):
        return False

    # sqlite stores 1 as bool. comparing as strings no bueno
    return bool(edge1.get('symmetric_edge', None)) == bool(edge2.get('symmetric_edge', None))


def _process_edges(source_edges, compare_edges, edge_ops, upgrade_op, edge_mismatch_fn=None):
    alter_ops = []

    for sch, edges in source_edges.items():

        new_edges = []

        edges_for_sch = compare_edges.get(sch)
        if edges_for_sch is None:
            edges_for_sch = {}

        for k, edge in edges.items():
            compare_edge = edges_for_sch.get(edge['edge_name'])

            if compare_edge is None:
                new_edges.append(edge)
            else:
                # edge exists, let's confirm everything is the same
                # if there's a mismatch, modify the edge to fix it
                # we should have validators in the schema input that makes
                # sure we can't change these by accident
                if edge_mismatch_fn is not None and not _edges_equal(compare_edge, edge):
                    alter_op = edge_mismatch_fn(edge, compare_edge, sch)
                    alter_ops.append(alter_op)
                    pass

        if len(new_edges) > 0:
            edge_ops.append(
                upgrade_op(new_edges, schema=sch)
            )

        # do any alter operation after the add/remove edge op
        [edge_ops.append(alter_op) for alter_op in alter_ops]


def _dialect_name(autogen_context: AutogenContext) -> str:
    return autogen_context.connection.dialect.name


# why isn't this just metadata.sorted_tables?
def _table_exists(autogen_context: AutogenContext):
    if autogen_context.opts.get("ent_schema_sql"):
        return False
    dialect_map = {
        'sqlite': _execute_sqlite_dialect,
        'postgresql': _execute_postgres_dialect,
    }

    dialect = _dialect_name(autogen_context)

    if dialect_map[dialect] is None:
        raise Exception("unsupported dialect")

    return dialect_map[dialect](autogen_context.connection)


def _execute_postgres_dialect(connection: sa.engine.Connection):
    row = connection.execute(sa.text(
            "SELECT to_regclass('assoc_edge_config') IS NOT NULL as exists" 
        )
    )
    res = row.first()._asdict()
    return res["exists"]


def _execute_sqlite_dialect(connection: sa.engine.Connection):
    row = connection.execute(sa.text(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='assoc_edge_config'",
        )
    )
    res = row.first()
    return res is not None


def _get_schema_key(schema):
    if schema is None:
        return 'public'
    return schema


def _meta_to_db_edge_mismatch(meta_edge, db_edge, sch):
    return ops.ModifyEdgeOp(
        meta_edge['edge_type'],
        meta_edge,
        db_edge,
        schema=sch
    )


def _create_tuple_key(row, pkeys):
    l = []
    for key in pkeys:
        if not key in row:
            raise ValueError(f"pkey {key} was not found in row")
        l.append(row[key])
    return tuple(l)


def _snapshot_seed_tables(autogen_context, upgrade_ops):
    connection = autogen_context.connection
    # Reflection owns eligibility: in particular, system catalogs and temporary
    # tables must not become reconciliation targets merely because they resolve.
    seeded = {name for data in autogen_context.metadata.info["data"].values() for name in data}
    if not seeded:
        return set()
    table_names = [name for name in autogen_context.inspector.get_table_names() if name in seeded]
    if not table_names:
        return set()
    # Use the active path, not dialect.default_schema_name, which can be cached
    # before dev-schema setup. Unqualified CREATE TABLE uses current_schema().
    default_schema, search_path = connection.execute(sa.text(
        "SELECT current_schema(), current_schemas(true)"
    )).one()
    created_tables = {
        (op.schema or default_schema, op.table_name)
        for op in upgrade_ops.ops if isinstance(op, alembicops.CreateTableOp)
    }
    # Resolve only eligible real tables. Visibility also excludes physical tables
    # hidden by views, which retain insert-only seeding.
    baseline_tables = connection.execute(sa.text("""
        SELECT n.nspname, c.relname, e.extname, e.extversion
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_class'::regclass
          AND d.objid = c.oid AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e'
        LEFT JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
        WHERE c.relname = ANY(CAST(:table_names AS text[]))
          AND pg_catalog.pg_table_is_visible(c.oid)
    """), {"table_names": table_names})
    managed = {
        op.extension["name"]: op.extension["version"]
        for op in _get_pending_extension_ops(autogen_context) if isinstance(op, ops.CreateExtensionOp)
    }
    tables = set()
    for table_schema, table_name, owner, version in baseline_tables:
        for schema in search_path:
            # A planned table at or before the baseline relation receives fresh
            # inserts. Same-named creations later in the path are unrelated.
            if (schema, table_name) in created_tables:
                break
            if schema == table_schema:
                # A diff against packaged rows is only meaningful for the
                # package version that supplied those rows.
                if owner in managed and managed[owner] != version:
                    raise ValueError(
                        f'cannot reconcile snapshot seeds for "{table_name}": pin db extension '
                        f'"{owner}" to baseline version "{version}" or use a matching baseline'
                    )
                tables.add(table_name)
                break
    return tables


@ comparators.dispatch_for('schema', priority=DispatchPriority.LAST)
def compare_data(autogen_context, upgrade_ops, schemas):
    # TODO not using schema correctly
    # https: // github.com/lolopinto/ent/issues/123

    data = autogen_context.metadata.info.setdefault("data", {})

    snapshot = autogen_context.opts.get("ent_schema_sql")
    db_metadata = sa.MetaData()
    if not snapshot:
        db_metadata.reflect(autogen_context.inspector.bind)
    baseline_tables = _snapshot_seed_tables(autogen_context, upgrade_ops) if snapshot else set()

    for sch in schemas:
        sch = _get_schema_key(sch)

        if not sch in data:
            continue

        schema_data = data.get(sch, {})
        for table_name in schema_data:
            table_data = schema_data[table_name]

            pkeys = table_data.get('pkeys', None)
            if pkeys is None or not isinstance(pkeys, list):
                raise ValueError("pkeys needs to be a list")

            rows = table_data.get('rows', None)
            if rows is None or not isinstance(rows, list):
                # we want list of dict...
                raise ValueError("rows needs to be a list")

            # verify that each row is valid + create tuple key
            data_rows = {_create_tuple_key(row, pkeys): row for row in rows}

            table_exists = table_name in db_metadata.tables
            if snapshot:
                # Application tables created by this snapshot start empty, even
                # if an incidental extension member shares their name. Tables
                # provisioned outside the snapshot retain seed reconciliation.
                table_exists = table_name in baseline_tables
            if not table_exists:
                if rows:
                    upgrade_ops.ops.append(ops.AddRowsOp(
                        table_name, pkeys, rows))
            else:
                _compare_db_values(autogen_context, upgrade_ops,
                                   table_name, pkeys, data_rows)


def _compare_db_values(autogen_context, upgrade_ops, table_name, pkeys, data_rows):
    connection = autogen_context.connection
    query = f"SELECT * FROM {table_name}"

    db_rows = {}
    for row in connection.execute(sa.text(query)):
        d = row._asdict()
        t = _create_tuple_key(d, pkeys)
        db_rows[t] = d

    deleted_rows = []
    new_rows = []
    modified_new_rows = []
    modified_old_rows = []
    for t in db_rows:
        db_row = db_rows[t]
        if t in data_rows:
            data_row = data_rows[t]
            if db_row != data_row:
                # check to see if keys are the same
                # check db since it has all the keys
                for key in db_row:
                    if db_row[key] != data_row.get(key, None):
                        modified_new_rows.append(data_row)
                        modified_old_rows.append(db_row)
                        break
        else:
            deleted_rows.append(db_row)

    for t in data_rows:
        if t not in db_rows:
            new_rows.append(data_rows[t])

    if len(new_rows) > 0:
        upgrade_ops.ops.append(ops.AddRowsOp(
            table_name, pkeys, new_rows))

    if len(deleted_rows) > 0:
        upgrade_ops.ops.append(ops.RemoveRowsOp(
            table_name, pkeys, deleted_rows))

    if len(modified_new_rows) > 0:
        if len(modified_new_rows) != len(modified_old_rows):
            raise ValueError(
                "length of modified old and new rows should be the same")

        upgrade_ops.ops.append(ops.ModifyRowsOp(
            table_name, pkeys, modified_new_rows, modified_old_rows))


@ comparators.dispatch_for("schema", priority=DispatchPriority.LAST)
def compare_schema(autogen_context, upgrade_ops, schemas):
    db_metadata = sa.MetaData()
    if not autogen_context.opts.get("ent_schema_sql"):
        db_metadata.reflect(autogen_context.inspector.bind)

    # TODO schema not being used
    # https://github.com/lolopinto/ent/issues/123
    for sch in schemas:
        conn_tables = {
            table.name: table for table in db_metadata.sorted_tables}
        metadata_tables = {
            table.name: table for table in autogen_context.metadata.sorted_tables}

        # trying to detect change in tables
        for name in conn_tables:
            if name in metadata_tables:
                _check_existing_table(
                    conn_tables[name], metadata_tables[name], upgrade_ops, sch)
            else:
                _check_removed_table(conn_tables[name], upgrade_ops, sch)

        for name in metadata_tables:
            if not name in conn_tables:
                _check_new_table(metadata_tables[name], upgrade_ops, sch)


@comparators.dispatch_for("schema", priority=DispatchPriority.LAST)
def _order_migration_operations(autogen_context, upgrade_ops, schemas):
    if _dialect_name(autogen_context) == "postgresql":
        postgresql_dependencies.collect_index_foreign_keys(autogen_context, upgrade_ops, schemas)
    migration_ordering.order_upgrade(upgrade_ops, dialect_name=_dialect_name(autogen_context))


def _check_removed_table(metadata_table, upgrade_ops, sch):
    for column in metadata_table.columns:
        _check_removed_column(column, upgrade_ops, sch)


# this should be in a table comparison...
def _check_existing_table(conn_table, metadata_table, upgrade_ops, sch):
    conn_columns = {col.name: col for col in conn_table.columns}
    metadata_columns = {
        col.name: col for col in metadata_table.columns}

    for name in conn_columns:
        if not name in metadata_columns:
            # dropped column (potentially dropped type)
            _check_removed_column(conn_columns[name], upgrade_ops, sch)
        else:
            _check_if_enum_values_changed(
                upgrade_ops, conn_columns[name], metadata_columns[name], sch)

    for name in metadata_columns:
        if not name in conn_columns:
            _check_new_column(metadata_columns[name], upgrade_ops, sch)

    conn_constraints = {
        constraint.name: constraint for constraint in conn_table.constraints}
    meta_constraints = {
        constraint.name: constraint for constraint in metadata_table.constraints}

    new_ops = []

    for name in conn_constraints:
        # no name, ignore
        # we don't do anything with None constraints and if we get here
        # it's something autogenerated or something else
        if name is None:
            continue

        constraint = conn_constraints[name]
        if not name in meta_constraints and isinstance(constraint, sa.CheckConstraint):
            if not constraint._type_bound:
                new_ops.append(
                    ops.OurDropConstraintOp.from_constraint(constraint))

    for name in meta_constraints:
        constraint = meta_constraints[name]
        if not name in conn_constraints and isinstance(constraint, sa.CheckConstraint):
            if not constraint._type_bound:
                new_ops.append(
                    ops.OurCreateCheckConstraintOp.from_constraint(constraint))

    if len(new_ops) <= 0:
        return

    existing_op = False
    for index, op in enumerate(upgrade_ops.ops):
        if not isinstance(op, alembicops.ModifyTableOps):
            continue
        if op.table_name != metadata_table.name:
            continue

        existing_op = True
        l = list(op.ops)
        # append the new ops to existing modify table ops for that table
        [l.append(new_op) for new_op in new_ops]
        # swap out the modify table ops object with new one with new ops
        upgrade_ops.ops[index] = alembicops.ModifyTableOps(
            metadata_table.name, l, schema=sch
        )
        break

    if not existing_op:
        upgrade_ops.ops.append(
            alembicops.ModifyTableOps(
                metadata_table.name, new_ops, schema=sch)
        )


def _check_new_column(metadata_column, upgrade_ops, sch):
    metadata_type = metadata_column.type
    if not isinstance(metadata_type, postgresql.ENUM):
        return

    upgrade_ops.ops.append(
        ops.AddEnumOp(metadata_type.name, metadata_type.enums, schema=sch)
    )


def _check_removed_column(conn_column, upgrade_ops, sch):
    conn_type = conn_column.type
    if not isinstance(conn_type, postgresql.ENUM):
        return

    # column being removed. remove type also
    # we assume 1-1 for now
    upgrade_ops.ops.append(
        ops.DropEnumOp(conn_type.name, conn_type.enums, schema=sch)
    )


def _check_new_table(metadata_table, upgrade_ops, sch):
    for column in metadata_table.columns:
        _check_new_column(column, upgrade_ops, sch)


def _check_if_enum_values_changed(upgrade_ops, conn_column, metadata_column, sch):
    conn_type = conn_column.type
    metadata_type = metadata_column.type

    # not enums, bye
    if not isinstance(conn_type, postgresql.ENUM) or not isinstance(metadata_type, postgresql.ENUM):
        return

    # enums are the same, bye
    if conn_type.enums == metadata_type.enums:
        return

    conn_enums = {k: k for k in conn_type.enums}
    metadata_enums = {k: k for k in metadata_type.enums}
    for key in conn_enums:
        if key not in metadata_enums:
            raise ValueError("postgres doesn't support enum removals")

    enum_ops = []
    l = len(metadata_type.enums)
    for index, value in enumerate(metadata_type.enums):
        if value not in conn_enums:
            # if not last item use BEFORE
            # options are:
            # ALTER TYPE enum_type ADD VALUE 'new_value';
            # ALTER TYPE enum_type ADD VALUE 'new_value' BEFORE 'old_value';
            # we don't need after since the previous 2 suffice so don't officially support that
            # ALTER TYPE enum_type ADD VALUE 'new_value' AFTER 'old_value';
            # only add before if previously existed
            if index != l - 1 and metadata_type.enums[index+1] in conn_enums:
                enum_ops.append(
                    ops.AlterEnumOp(conn_type.name, value, schema=sch,
                                    before=metadata_type.enums[index + 1])
                )
            else:
                enum_ops.append(
                    ops.AlterEnumOp(conn_type.name, value, schema=sch)
                )

    upgrade_ops.ops.extend(enum_ops)


@ comparators.dispatch_for("table", priority=DispatchPriority.LAST)
def _compare_indexes(autogen_context: AutogenContext,
                     modify_table_ops: alembicops.ModifyTableOps,
                     schema,
                     tname: str,
                     conn_table: sa.Table | None,
                     metadata_table: sa.Table,
                     ):

    changed_column_types = {
        op.column_name for op in modify_table_ops.ops
        if isinstance(op, alembicops.AlterColumnOp) and op.modify_type is not None
    }
    added_columns = {
        op.column.name for op in modify_table_ops.ops
        if isinstance(op, alembicops.AddColumnOp)
    }
    raw_db_indexes = _get_raw_db_indexes(
        autogen_context, conn_table)
    all_conn_indexes = raw_db_indexes.get('all')
    raw_only_conn_indexes = raw_db_indexes.get('missing')
    conn_indexes = {}
    meta_indexes = {}

    def is_full_text_index(index):
        if isinstance(index, FullTextIndex):
            return True

        expressions = index.expressions
        return len(expressions) == 1 and isinstance(expressions[0], TextClause)

    if conn_table is not None:
        conn_indexes = {
            index.name: index for index in conn_table.indexes}

    if metadata_table is not None:
        meta_indexes = {
            index.name: index for index in metadata_table.indexes}

    # sqlalchemy correctly reflects these expressions now but
    # alembic doesn't necessarily autogenerate these correctly so we go through
    # and make the right changes to these FullText indexes
    # https://github.com/sqlalchemy/alembic/issues/1098

    to_remove_list = []
    for i in range(len(modify_table_ops.ops)):
        op = modify_table_ops.ops[i]
        if isinstance(op, alembicops.CreateIndexOp) and op.index_name in meta_indexes:
            index = meta_indexes[op.index_name]

            if is_full_text_index(index):
                # automerge trying to add it again, remove it from here...
                to_remove = op.index_name in all_conn_indexes

                if to_remove:
                    to_remove_list.append(op)
                else:
                    modify_table_ops.ops[i] = ops.CreateFullTextIndexOp(
                        index.name,
                        index.table.name,
                        schema=schema,
                        table=index.table,
                        unique=index.unique,
                        info=index.info,
                    )
            continue

        if isinstance(op, alembicops.DropIndexOp) and op.index_name in conn_indexes:
            conn_index = conn_indexes.get(op.index_name, None)
            if is_full_text_index(conn_index):
                # automerge trying to drop it again, remove it from here...
                to_remove = op.index_name in meta_indexes
                if to_remove:
                    to_remove_list.append(op)
                else:
                    raw_index = all_conn_indexes.get(conn_index.name, {})
                    full_text_info = {
                        'postgresql_using': raw_index.get('postgresql_using')
                        or _get_index_signature(conn_index, raw_index).get('postgresql_using')
                        or 'gin',
                        'postgresql_using_internals': raw_index.get('postgresql_using_internals')
                        or normalize_clause_text(conn_index.expressions[0], None),
                    }
                    for key in ('postgresql_concurrently', 'postgresql_where'):
                        value = _get_index_kwarg(conn_index, key)
                        if _index_option_is_set(key, value):
                            full_text_info[key] = value

                    modify_table_ops.ops[i] = ops.DropFullTextIndexOp(
                        conn_index.name,
                        conn_index.table.name,
                        info=full_text_info,
                        table=conn_table,
                    )
            continue

    for op in to_remove_list:
        modify_table_ops.ops.remove(op)

    for name, raw_index in raw_only_conn_indexes.items():
        if name in meta_indexes:
            continue
        if not _raw_index_is_full_text(raw_index):
            continue
        modify_table_ops.ops.append(
            ops.DropFullTextIndexOp(
                name,
                tname,
                info=_get_full_text_index_info(None, raw_index),
                table=conn_table,
            )
        )

    for name, index in meta_indexes.items():
        # Match Alembic's changed-index filter contract before parsing predicates
        # or emitting replacements, including indexes handled by the full-text path.
        if not autogen_context.run_object_filters(
            index, name, "index", False, conn_indexes.get(name),
        ):
            continue

        if is_full_text_index(index) and name in all_conn_indexes:
            predicates_differ = _index_predicates_differ(
                autogen_context, index, conn_indexes.get(name),
                all_conn_indexes[name], conn_table,
                changed_column_types=changed_column_types,
                added_columns=added_columns,
            )
            if predicates_differ or _full_text_index_signatures_differ(
                index,
                conn_indexes.get(name),
                all_conn_indexes.get(name, {}),
            ):
                _remove_generic_index_ops(modify_table_ops, name)

                conn_index = conn_indexes.get(name)
                if conn_index is None or is_full_text_index(conn_index):
                    modify_table_ops.ops.append(
                        ops.DropFullTextIndexOp(
                            name,
                            tname,
                            info=_get_full_text_index_info(
                                conn_index,
                                all_conn_indexes.get(name, {}),
                            ),
                            table=conn_table,
                        )
                    )
                else:
                    modify_table_ops.ops.append(
                        alembicops.DropIndexOp.from_index(conn_index))

                modify_table_ops.ops.append(
                    ops.CreateFullTextIndexOp(
                        index.name,
                        index.table.name,
                        schema=schema,
                        table=index.table,
                        unique=index.unique,
                        info=index.info,
                    )
                )
            continue

        # Alembic does not compare partial-index predicates or all dialect options.
        if name in conn_indexes and isinstance(index, sa.Index):
            raw = all_conn_indexes.get(name, {})
            meta_signature = _get_index_signature(index, raw)
            conn_signature = _get_index_signature(conn_indexes[name], raw)
            # SQLAlchemy omits namespaces and default operator classes (e.g.
            # IVFFlat L2). Consult the catalog for explicitly requested classes.
            for col, expected in meta_signature["postgresql_ops"].items():
                actual = raw.get("operator_classes", {}).get(col)
                if actual:
                    namespace, opclass = actual
                    if operator_class_matches(expected, namespace, opclass):
                        conn_signature["postgresql_ops"][col] = expected
                        continue
                    if "." in expected:
                        preparer = autogen_context.connection.dialect.identifier_preparer
                        quote = preparer.quote_identifier if expected.startswith('"') else preparer.quote
                        opclass = f"{quote(namespace)}.{opclass}"
                    conn_signature["postgresql_ops"][col] = opclass

            predicates_differ = _index_predicates_differ(
                autogen_context, index, conn_indexes[name],
                all_conn_indexes.get(name, {}), conn_table,
                changed_column_types=changed_column_types,
                added_columns=added_columns,
            )
            if predicates_differ or _index_signatures_differ(meta_signature, conn_signature):
                # Alembic may already have replaced this index for a column or
                # uniqueness change. Emit a single replacement with all options.
                _remove_generic_index_ops(modify_table_ops, name)
                conn_index = conn_indexes[name]
                if conn_signature.get('postgresql_using') is not None:
                    conn_index.kwargs['postgresql_using'] = conn_signature.get('postgresql_using')
                if conn_signature.get('postgresql_ops'):
                    conn_index.kwargs['postgresql_ops'] = conn_signature.get('postgresql_ops')
                if conn_signature.get('postgresql_with'):
                    conn_index.kwargs['postgresql_with'] = conn_signature.get('postgresql_with')

                modify_table_ops.ops.append(
                    alembicops.DropIndexOp.from_index(conn_index))

                create_op = alembicops.CreateIndexOp.from_index(index)
                create_op.kw.update(_get_create_index_kwargs(index, meta_signature))
                modify_table_ops.ops.append(create_op)

# this handles computed columns changing and so drops and re-creates the column.


@ comparators.dispatch_for("table", priority=DispatchPriority.LAST)
def _compare_generated_column(autogen_context: AutogenContext,
                              modify_table_ops: alembicops.ModifyTableOps,
                              schema,
                              tname: str,
                              conn_table: sa.Table | None,
                              metadata_table: sa.Table | None,
                              ) -> None:

    if conn_table is None or metadata_table is None:
        return

    col_to_index = {}

    for idx in metadata_table.indexes:
        if len(idx.columns) == 1:
            col_to_index[idx.columns[0].name] = idx

    for conn_col in conn_table.columns:
        if not conn_col.computed:
            continue

        index = col_to_index.get(conn_col.name, None)
        if index is None:
            continue

        index_type = index.kwargs.get('postgresql_using')

        for meta_col in metadata_table.columns:
            if meta_col.name == conn_col.name and meta_col.computed is not None:

                conn_info = _parse_postgres_using_internals(
                    str(conn_col.computed.sqltext), index_type)
                meta_info = _parse_postgres_using_internals(
                    str(meta_col.computed.sqltext), index_type)

                # this is using underlying columns so we use drop and create directly
                if conn_info['columns'] != meta_info['columns']:
                    modify_table_ops.ops = [
                        op for op in modify_table_ops.ops
                        if not (
                            isinstance(op, (alembicops.CreateIndexOp, alembicops.DropIndexOp))
                            and op.index_name == index.name
                        )
                    ]

                    # we'll have to change the entire beh
                    create_index = alembicops.CreateIndexOp(
                        index.name,
                        index.table.name,
                        index.columns,
                        **_get_create_index_kwargs(index),
                    )

                    modify_table_ops.ops.append(
                        alembicops.DropIndexOp(
                            index.name,
                            conn_table.name,
                            schema=schema,
                            info={
                                'postgresql_using': index_type,
                            },
                            _reverse=create_index,
                            # also pass this here so that downgrade does the right thing
                            # TODO need to make sure we test upgrade/downgrade paths are the same.
                            postgresql_using=index_type,
                        )
                    )
                    modify_table_ops.ops.append(
                        alembicops.DropColumnOp.from_column_and_tablename(
                            schema, tname, conn_col
                        )
                    )
                    modify_table_ops.ops.append(
                        alembicops.AddColumnOp.from_column_and_tablename(
                            schema, tname, meta_col
                        )
                    )

                    modify_table_ops.ops.append(
                        create_index
                    )

# Pull structured index metadata from pg_catalog so compare logic does not
# depend on parsing pg_indexes.indexdef text.
def _get_raw_db_indexes(autogen_context: AutogenContext, conn_table: sa.Table | None):
    if conn_table is None or _dialect_name(autogen_context) != 'postgresql':
        return {'missing': {}, 'all': {}}

    missing = {}
    all_indices = {}
    names = set([index.name for index in conn_table.indexes] +
                [constraint.name for constraint in conn_table.constraints])
    for row in _get_db_index_key_rows(
        autogen_context.connection,
        conn_table.name,
        conn_table.schema,
    ):
        row_dict = row._asdict()
        name = row_dict['index_name']
        payload = all_indices.setdefault(
            name,
            {
                'postgresql_using': row_dict['access_method'],
                'postgresql_where': row_dict['predicate'],
                'postgresql_using_internals': None,
                'postgresql_ops': {},
                'postgresql_with': {},
                '_key_definitions': [],
            },
        )
        key_definition = row_dict.get('key_definition')
        if key_definition:
            payload['_key_definitions'].append(key_definition)
        column_name = row_dict.get('column_name')
        operator_class = row_dict.get('operator_class')
        if column_name and operator_class:
            if not row_dict.get('operator_default'):
                payload['postgresql_ops'][column_name] = operator_class
            if row_dict.get('operator_schema'):
                payload.setdefault('operator_classes', {})[column_name] = (
                    row_dict['operator_schema'], operator_class,
                )

    for row in _get_db_index_storage_rows(
        autogen_context.connection,
        conn_table.name,
        conn_table.schema,
    ):
        row_dict = row._asdict()
        name = row_dict['index_name']
        payload = all_indices.get(name)
        if payload is None:
            continue
        option_name = row_dict.get('option_name')
        option_value = row_dict.get('option_value')
        if option_name and option_value is not None:
            payload['postgresql_with'][option_name] = option_value

    for name, payload in all_indices.items():
        key_definitions = payload.pop('_key_definitions', [])
        if key_definitions:
            payload['postgresql_using_internals'] = ', '.join(key_definitions)

        # missing!
        if name not in names:
            missing[name] = payload

    return {'missing': missing, 'all': all_indices}


def _get_db_index_key_rows(
    connection: sa.engine.Connection, tname: str, schema_name: str | None = None
):
    return connection.execute(
        sa.text(
            """
            SELECT
                idx.relname AS index_name,
                am.amname AS access_method,
                pg_get_expr(i.indpred, i.indrelid) AS predicate,
                key_parts.ord AS key_position,
                pg_get_indexdef(i.indexrelid, key_parts.ord::int, false) AS key_definition,
                attr.attname AS column_name,
                opc.opcname AS operator_class,
                opc.opcdefault AS operator_default,
                opns.nspname AS operator_schema
            FROM pg_index AS i
            JOIN pg_class AS idx
                ON idx.oid = i.indexrelid
            JOIN pg_class AS tbl
                ON tbl.oid = i.indrelid
            JOIN pg_namespace AS ns
                ON ns.oid = tbl.relnamespace
            JOIN pg_am AS am
                ON am.oid = idx.relam
            LEFT JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS key_parts(attnum, ord)
                ON key_parts.ord <= i.indnkeyatts
            LEFT JOIN pg_attribute AS attr
                ON attr.attrelid = tbl.oid AND attr.attnum = key_parts.attnum
            LEFT JOIN LATERAL unnest(i.indclass) WITH ORDINALITY AS opclasses(opclass_oid, ord)
                ON opclasses.ord = key_parts.ord
            LEFT JOIN pg_opclass AS opc
                ON opc.oid = opclasses.opclass_oid
            LEFT JOIN pg_namespace AS opns
                ON opns.oid = opc.opcnamespace
            WHERE tbl.relname = :table_name
              AND ns.nspname = COALESCE(:schema_name, current_schema())
            ORDER BY idx.relname, key_parts.ord
            """
        ),
        {
            'table_name': tname,
            'schema_name': schema_name,
        },
    )


def _get_db_index_storage_rows(
    connection: sa.engine.Connection, tname: str, schema_name: str | None = None
):
    return connection.execute(
        sa.text(
            """
            SELECT
                idx.relname AS index_name,
                opt.option_name,
                opt.option_value
            FROM pg_index AS i
            JOIN pg_class AS idx
                ON idx.oid = i.indexrelid
            JOIN pg_class AS tbl
                ON tbl.oid = i.indrelid
            JOIN pg_namespace AS ns
                ON ns.oid = tbl.relnamespace
            LEFT JOIN LATERAL pg_options_to_table(idx.reloptions) AS opt
                ON true
            WHERE tbl.relname = :table_name
              AND ns.nspname = COALESCE(:schema_name, current_schema())
            ORDER BY idx.relname, opt.option_name
            """
        ),
        {
            'table_name': tname,
            'schema_name': schema_name,
        },
    )


def _remove_generic_index_ops(
    modify_table_ops: alembicops.ModifyTableOps,
    name: str,
):
    modify_table_ops.ops = [
        op for op in modify_table_ops.ops
        if not (
            isinstance(op, (alembicops.CreateIndexOp, alembicops.DropIndexOp))
            and op.index_name == name
        )
    ]


def _normalize_full_text_using(using):
    if using in (None, False, ''):
        return 'gin'
    return str(using)


def _normalize_full_text_column(column):
    normalized = str(column).strip()
    if normalized.endswith('::text'):
        normalized = normalized[:-6]
    if '.' in normalized:
        normalized = normalized.rsplit('.', 1)[1]
    return normalized.strip().strip('"')


def _normalize_full_text_expression(expression):
    if expression is None:
        return None
    return re.sub(r'\s+', ' ', str(expression).strip())


def _get_full_text_index_info(
    index: sa.Index | None, raw_index: dict[str, Any]
) -> dict[str, Any]:
    info = dict(index.info or {}) if index is not None else {}
    if not info.get('postgresql_using'):
        info['postgresql_using'] = (
            raw_index.get('postgresql_using')
            or (
                _get_index_kwarg(index, 'postgresql_using')
                if index is not None else None
            )
            or 'gin'
        )
    if not info.get('postgresql_using_internals'):
        internals = raw_index.get('postgresql_using_internals')
        if (
            internals is None
            and index is not None
            and len(index.expressions) == 1
        ):
            internals = normalize_clause_text(index.expressions[0], None)
        info['postgresql_using_internals'] = internals

    for key in ('postgresql_concurrently', 'postgresql_where'):
        if _index_option_is_set(key, info.get(key)):
            continue
        if raw_index.get(key) is not None:
            info[key] = raw_index[key]
            continue
        if index is None:
            continue
        value = _get_index_kwarg(index, key)
        if _index_option_is_set(key, value):
            info[key] = value

    return info


def _get_full_text_index_signature(
    index: sa.Index | None, raw_index: dict[str, Any]
) -> dict[str, Any]:
    info = _get_full_text_index_info(index, raw_index)
    using = _normalize_full_text_using(info.get('postgresql_using'))
    internals = info.get('postgresql_using_internals')
    if internals is None:
        return {
            'postgresql_using': using,
            'postgresql_using_internals': None,
        }

    parsed = _parse_postgres_using_internals(internals, using)
    fulltext = parsed.get('fulltext') if parsed is not None else None
    if fulltext is not None:
        return {
            'postgresql_using': _normalize_full_text_using(
                fulltext.get('indexType') or using
            ),
            'language': fulltext.get('language'),
            'columns': [
                _normalize_full_text_column(col)
                for col in parsed.get('columns', [])
            ],
            'is_full_text_expression': True,
        }

    if parsed is not None and parsed.get('columns') is not None:
        return {
            'postgresql_using': using,
            'columns': [
                _normalize_full_text_column(col)
                for col in parsed.get('columns', [])
            ],
            'is_full_text_expression': False,
        }

    return {
        'postgresql_using': using,
        'postgresql_using_internals': _normalize_full_text_expression(internals),
    }


def _full_text_index_signatures_differ(
    meta_index: sa.Index, conn_index: sa.Index | None, raw_index: dict[str, Any]
) -> bool:
    return (
        _get_full_text_index_signature(meta_index, {})
        != _get_full_text_index_signature(conn_index, raw_index)
    )


def _raw_index_is_full_text(raw_index: dict[str, Any]) -> bool:
    return _get_full_text_index_signature(None, raw_index).get(
        'is_full_text_expression'
    ) is True


def _normalize_index_using(using):
    if using in (None, False, '', 'btree'):
        return None
    return using


def _normalize_index_map(value) -> dict[str, str]:
    if value in (None, False):
        return {}
    return {
        str(key): str(val)
        for key, val in dict(value).items()
    }


def _index_option_is_set(key, value):
    # SQL expressions cannot be truth-tested, and a FALSE predicate is present.
    return value is not None and (key.endswith('_where') or value is not False)


def _get_index_kwarg(index: sa.Index, key: str):
    value = index.kwargs.get(key)
    if _index_option_is_set(key, value):
        return value

    postgres_options = index.dialect_options.get('postgresql')
    if postgres_options is not None:
        value = postgres_options.get(key.removeprefix('postgresql_'))
        if _index_option_is_set(key, value):
            return value
    return None


def _get_index_signature(index: sa.Index, raw_index: dict[str, Any]) -> dict[str, Any]:
    return {
        'postgresql_using': _normalize_index_using(
            _get_index_kwarg(index, 'postgresql_using') or raw_index.get('postgresql_using')
        ),
        'postgresql_ops': _normalize_index_map(
            _get_index_kwarg(index, 'postgresql_ops') or raw_index.get('postgresql_ops')
        ),
        'postgresql_with': _normalize_index_map(
            _get_index_kwarg(index, 'postgresql_with') or raw_index.get('postgresql_with')
        ),
    }


def _index_predicate(index: sa.Index | None, dialect, raw_index):
    key = f'{dialect.name}_where'
    value = None
    if index is not None:
        value = index.info.get(key) if isinstance(index, FullTextIndex) else None
        if value is None:
            value = index.kwargs.get(key)
    if value is None:
        value = raw_index.get(key)
    return compile_index_predicate(value, dialect)


def _index_predicates_differ(
    autogen_context, meta_index, conn_index, raw_index, conn_table, *, changed_column_types, added_columns,
):
    connection = autogen_context.connection
    # These expressions are sent as SQL without DBAPI parameters. Avoid pyformat
    # escaping percent signs inside literals when compiling them for comparison.
    dialect = literal_sql_dialect(connection.dialect)
    meta_predicate = _index_predicate(meta_index, dialect, {})
    conn_predicate = _index_predicate(conn_index, dialect, raw_index)
    if meta_predicate == conn_predicate:
        return False
    if dialect.name != 'postgresql':
        return True
    # Extension comparison runs after table comparison. Use the same planner to
    # identify create/update/schema-move operations before a failed parse could
    # abort the savepoint and prevent querying the extension catalog.
    has_extension_changes = bool(_get_pending_extension_ops(autogen_context))
    # Enum reflection can omit a schema visible through the search path. Resolve
    # type identities while catalog queries can still run, before parsing SQL.
    pending_enums = _get_pending_enum_changes(autogen_context)

    # PostgreSQL deparses predicates with extra parentheses, implicit casts, and
    # rewrites such as IN -> ANY. Ask its parser to render both expressions in the
    # same WHERE context, without executing them or stripping meaningful SQL.
    # This applies boolean coercion to unknown literals such as NULL or 'false'.
    # PostgreSQL omits a constant TRUE index predicate, so an absent predicate
    # must compare as TRUE rather than immediately count as an addition/removal.
    # The temporary view is confined to a savepoint that is always rolled back.
    view_name = f'ent_index_predicate_{uuid.uuid4().hex}'
    savepoint = connection.begin_nested()
    checking_without_table = False
    try:
        definitions = []
        for predicate in (meta_predicate, conn_predicate):
            query = sa.select(sa.literal_column('1')).select_from(conn_table).where(
                sa.literal_column(predicate if predicate is not None else 'TRUE'),
            )
            connection.exec_driver_sql(
                f'CREATE OR REPLACE TEMP VIEW {view_name} AS {query.compile(dialect=dialect)}',
                execution_options={'no_parameters': True},
            )
            definitions.append(connection.execute(
                sa.text('SELECT pg_get_viewdef(to_regclass(:view_name), false)'),
                {'view_name': f'pg_temp.{view_name}'},
            ).scalar_one())
        if definitions[0] != definitions[1]:
            return True
        # Equality to an absent predicate proves constant TRUE independently of
        # column types. Otherwise inspect resolved dependencies before accepting
        # equality under the old types: a DATE parser can discard timestamp time.
        if not changed_column_types or meta_predicate is None or conn_predicate is None:
            return False
        columns = _predicate_column_dependencies(connection, view_name, conn_table, dialect)
        if columns is not None:
            return not changed_column_types.isdisjoint(columns)
        # Relation-level dependencies can mean a whole-row predicate or a
        # constant. Parsing without a FROM proves independence for constants;
        # whole-row references fail and retain conservative recreation below.
        query = sa.select(sa.literal_column('1')).where(sa.literal_column(meta_predicate))
        checking_without_table = True
        connection.exec_driver_sql(
            f'CREATE OR REPLACE TEMP VIEW {view_name} AS {query.compile(dialect=dialect)}',
            execution_options={'no_parameters': True},
        )
        # Composite casts can depend on the table's row type even without FROM.
        return _predicate_column_dependencies(connection, view_name, conn_table, dialect) is None
    except sa.exc.ProgrammingError as error:
        sqlstate = getattr(error.orig, 'pgcode', None)
        if sqlstate == '42703' and not checking_without_table:
            # A type change cannot excuse a missing column. Use actual AddColumn
            # operations (after filters), and attribute the reported reference to
            # this table instead of deferring because some column is being added.
            savepoint.rollback()
            if _pending_column_explains(error, connection, conn_table, added_columns):
                return True
            raise
        # Pending types or whole-row references can prevent comparison against
        # the old table context. Conservatively defer to index recreation.
        if changed_column_types:
            return True
        # A predicate can cast to a new enum declared on another table.
        if pending_enums.new_types and _pending_enum_type_explains(error, pending_enums):
            return True
        # A pending extension can supply missing functions/operators (42883),
        # types (42704), or schemas (3F000). Valid predicates still normalize as
        # usual; declarations for already installed extensions do not defer SQL.
        if has_extension_changes and sqlstate in ('42883', '42704', '3F000'):
            return True
        raise
    except sa.exc.DataError as error:
        if changed_column_types:
            return True
        if _postgres_error_signature(error)[:2] == ('22P02', 'enum_in'):
            # Attribute the observed error to a specific declared enum addition.
            # Another enum's pending label cannot make this predicate valid.
            # Roll back before the read-only CAST probes need this connection.
            savepoint.rollback()
            if _postgres_error_signature(error) in _pending_enum_label_errors(connection, pending_enums):
                return True
            raise
        raise
    finally:
        if savepoint.is_active:
            savepoint.rollback()


def _postgres_error_signature(error):
    original = error.orig
    diagnostic = getattr(original, 'diag', None)
    return (
        getattr(original, 'pgcode', None),
        getattr(diagnostic, 'source_function', None),
        getattr(diagnostic, 'message_primary', None),
    )


def _pending_column_explains(error, connection, table, added_columns):
    if not added_columns:
        return False
    source = _postgres_error_signature(error)[1]
    if source not in ('errorMissingColumn', 'unknown_attribute'):
        return False
    # PostgreSQL leaves diag.column_name empty for these parser errors. Decode
    # the reference at its character position using the server's string settings;
    # never extract a name from localized error text. Resolve the actual table
    # namespace, including search paths where the table is not in current_schema.
    settings = connection.execute(sa.text('''
        SELECT namespace.nspname AS schema, current_database() AS database,
            current_setting('standard_conforming_strings') AS standard_strings,
            current_setting('backslash_quote') AS backslash_quote
        FROM pg_catalog.pg_class relation
        JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE relation.oid = pg_catalog.to_regclass(:table_name)
    '''), {'table_name': literal_sql_dialect(connection.dialect).identifier_preparer.format_table(table)}).one()
    names = column_name_at_position(
        error.statement, error.orig.diag.statement_position,
        indirect=source == 'unknown_attribute',
        standard_conforming_strings=settings.standard_strings == 'on',
        backslash_quote=settings.backslash_quote != 'off',
    )
    if not names or names[-1] not in added_columns:
        return False
    qualifiers = names[:-1]
    if source == 'unknown_attribute' and qualifiers and qualifiers[0] in table.c:
        # (column).field addresses an existing composite-valued column rather
        # than the table's whole row, even if that column shares the table name.
        return False
    return qualifiers in (
        (), (table.name,), (settings.schema, table.name),
        (settings.database, settings.schema, table.name),
    )


def _pending_enum_type_explains(error, pending_enums):
    if _postgres_error_signature(error)[:2] != ('42704', 'typenameType'):
        return False
    names = type_name_at_position(
        error.statement, error.orig.diag.statement_position,
        standard_conforming_strings=pending_enums.standard_conforming_strings,
        backslash_quote=pending_enums.backslash_quote,
    )
    if not names:
        return False
    if len(names) == 3 and names[0] == pending_enums.database_name:
        names = names[1:]
    if len(names) == 2:
        return names in pending_enums.new_types
    if len(names) == 1:
        return any((schema, names[0]) in pending_enums.new_types for schema in pending_enums.search_path)
    return False


def _pending_enum_label_errors(connection, pending_enums):
    if pending_enums.label_errors is not None:
        return pending_enums.label_errors
    errors = set()
    for enum_type, labels in pending_enums.new_values.values():
        for label in labels:
            savepoint = connection.begin_nested()
            try:
                connection.execute(sa.select(sa.cast(sa.bindparam('enum_label', label), enum_type)))
            except sa.exc.DataError as error:
                signature = _postgres_error_signature(error)
                if signature[:2] != ('22P02', 'enum_in'):
                    raise
                # PostgreSQL supplies the localized message and quotes the
                # resolved type name. Compare exact errors from the same server;
                # do not extract names or values from English error text.
                errors.add(signature)
            finally:
                savepoint.rollback()
    pending_enums.label_errors = errors
    return errors


def _predicate_column_dependencies(connection, view_name, table, dialect):
    """Return resolved predicate columns, or None for whole-row dependencies."""
    rows = connection.execute(sa.text('''
        WITH RECURSIVE dependencies AS (
            SELECT dependency.refclassid, dependency.refobjid, dependency.refobjsubid
            FROM pg_rewrite AS rewrite
            JOIN pg_depend AS dependency
              ON dependency.classid = 'pg_rewrite'::regclass AND dependency.objid = rewrite.oid
            WHERE rewrite.ev_class = to_regclass(:view_name)
        ), dependency_types AS (
            SELECT type.oid, type.typrelid, type.typelem, type.typbasetype
            FROM dependencies JOIN pg_type AS type
              ON dependencies.refclassid = 'pg_type'::regclass AND type.oid = dependencies.refobjid
            UNION
            SELECT base.oid, base.typrelid, base.typelem, base.typbasetype
            FROM dependency_types JOIN pg_type AS base
              ON base.oid IN (dependency_types.typelem, dependency_types.typbasetype)
        )
        SELECT dependency.refobjsubid, attribute.attname, false AS composite_type
        FROM dependencies AS dependency
        LEFT JOIN pg_attribute AS attribute
          ON attribute.attrelid = dependency.refobjid AND attribute.attnum = dependency.refobjsubid
        WHERE dependency.refclassid = 'pg_class'::regclass
          AND dependency.refobjid = to_regclass(:table_name)
        UNION ALL
        SELECT 0, NULL, true FROM dependency_types WHERE typrelid <> 0
    '''), {
        'view_name': f'pg_temp.{view_name}',
        'table_name': dialect.identifier_preparer.format_table(table),
    }).mappings().all()
    # Composite casts may depend on the table's row shape even when a named
    # column suppresses its relation-level dependency. Follow array/domain links;
    # other composite types remain conservative because they can nest row types.
    if any(row['composite_type'] or row['refobjsubid'] == 0 or row['attname'] is None for row in rows):
        return None
    return {row['attname'] for row in rows}


def _get_pending_enum_changes(autogen_context):
    pending = _pending_schema_changes(autogen_context)
    if pending.enum_changes is None:
        pending.enum_changes = _plan_enum_changes(autogen_context)
    return pending.enum_changes


def _plan_enum_changes(autogen_context):
    # Predicates can cast to enums declared on any table. Read their identities
    # and labels together, once per comparison, before a parse aborts a savepoint.
    if autogen_context.metadata is None:
        return _PendingEnumChanges()
    connection = autogen_context.connection
    # These identifiers are bound values, so do not apply DBAPI percent escaping.
    preparer = literal_sql_dialect(connection.dialect).identifier_preparer
    columns = [
        column for table in autogen_context.metadata.tables.values()
        for column in table.columns if isinstance(column.type, postgresql.ENUM)
    ]
    changes = _PendingEnumChanges()
    if not columns:
        return changes
    rows = connection.execute(sa.text('''
        SELECT declared_enum.position,
            pg_catalog.to_regtype(declared_enum.type_name)::oid AS metadata_oid,
            pg_catalog.parse_ident(declared_enum.type_name)::name[] AS identifiers,
            current_schema() AS default_schema, current_schemas(true) AS search_path,
            current_database() AS database_name,
            current_setting('standard_conforming_strings') AS standard_conforming_strings,
            current_setting('backslash_quote') AS backslash_quote,
            attribute.atttypid AS column_oid,
            actual_type.typtype AS column_kind,
            ARRAY(SELECT enumlabel FROM pg_catalog.pg_enum
                  WHERE enumtypid = attribute.atttypid) AS labels
        FROM unnest(CAST(:tables AS text[]), CAST(:columns AS text[]), CAST(:types AS text[]))
            WITH ORDINALITY AS declared_enum(table_name, column_name, type_name, position)
        LEFT JOIN pg_catalog.pg_attribute AS attribute
            ON attribute.attrelid = pg_catalog.to_regclass(declared_enum.table_name)
            AND attribute.attname = declared_enum.column_name
            AND attribute.attnum > 0 AND NOT attribute.attisdropped
        LEFT JOIN pg_catalog.pg_type AS actual_type ON actual_type.oid = attribute.atttypid
    '''), {
        'tables': [preparer.format_table(column.table) for column in columns],
        'columns': [column.name for column in columns],
        'types': [preparer.format_type(column.type) for column in columns],
    })
    for row in rows:
        changes.search_path = tuple(row.search_path)
        changes.database_name = row.database_name
        changes.standard_conforming_strings = row.standard_conforming_strings == 'on'
        changes.backslash_quote = row.backslash_quote != 'off'
        if row.column_oid is None and row.metadata_oid is None:
            # New columns/tables emit AddEnumOp. A type change on an existing
            # column does not by itself declare a new enum migration.
            names = tuple(row.identifiers)
            for schema in _pending_schema_changes(autogen_context).enum_schemas:
                changes.new_types.add((schema or row.default_schema, names[-1]))
        elif row.metadata_oid == row.column_oid and row.column_kind == 'e':
            # Match actual OIDs, including explicit public schemas and quoted
            # names, without conflating a shadowed type with the column's enum.
            enum_type = columns[row.position - 1].type
            labels = set(enum_type.enums) - set(row.labels)
            if labels:
                entry = changes.new_values.setdefault(row.metadata_oid, (enum_type, set()))
                entry[1].update(labels)
    return changes


def _get_create_index_kwargs(
    index: sa.Index, signature: dict[str, Any] | None = None
) -> dict[str, Any]:
    kwargs = {}
    for key in (
        'postgresql_using',
        'postgresql_concurrently',
        'postgresql_where',
        'sqlite_where',
    ):
        value = index.kwargs.get(key)
        if _index_option_is_set(key, value):
            kwargs[key] = value

    if signature is not None:
        if signature.get('postgresql_ops'):
            kwargs['postgresql_ops'] = signature['postgresql_ops']
        if signature.get('postgresql_with'):
            kwargs['postgresql_with'] = signature['postgresql_with']

    return kwargs


def _index_signatures_differ(meta_signature: dict[str, Any], conn_signature: dict[str, Any]) -> bool:
    return meta_signature != conn_signature


# these 2 ported and updated from https://github.com/lolopinto/ent/pull/1223/files
def _parse_cols_from(curr: str):
    cols = []
    for s in curr.strip().split('||'):
        if not s:
            continue
        s = s.strip().strip('(').strip(')')
        # TODO we should test against different db versions. this is too brittle
        if s.startswith('COALESCE') or s.startswith('coalesce'):
            s = s[8:]
        if s.endswith('::text'):
            s = s[:-6]

        for s2 in s.split(','):
            s2 = s2.strip().strip('(').strip(')')
            if s2 == ' ' or s2 == "''" or s2 == "' '":
                continue

            cols.append(s2)

    return cols


sqltext_regex = re.compile(r"to_tsvector\((.+?), (.+)\)")


# 3 is tricky
# to_tsvector('english'::regconfig, ((((first_name || ' '::text) || last_name) || ' '::text) || (email_address)::text))
def _parse_postgres_using_internals(internals: str, index_type: str):
    # single-col to_tsvector('english'::regconfig, first_name)
    # multi-col to_tsvector('english'::regconfig, ((first_name || ' '::text) || last_name))
    m = sqltext_regex.match(internals)
    if m:
        groups = m.groups()
        lang = groups[0].rstrip("::regconfig").strip("'")

        cols = _parse_cols_from(groups[1])

        if len(cols) > 0:
            return {
                'columns': cols,
                'fulltext': {
                    'language': lang,
                    'indexType': index_type,
                }
            }

    cols = [col.strip() for col in internals.split(',')]
    # multi-column index
    if len(cols) > 1:
        return {
            'columns': cols,
        }

    return {}


@comparators.dispatch_for("column", subgroup="types")
def _compare_custom_postgres_type(
    autogen_context, alter_column_op, schema, tname, cname, conn_col, metadata_col,
):
    if (
        conn_col is None
        or metadata_col is None
        or not isinstance(metadata_col.type, CustomSQLAlchemyType)
        or _dialect_name(autogen_context) != "postgresql"
    ):
        return PriorityDispatchResult.CONTINUE

    from .runner import Runner

    connection = autogen_context.connection
    declaration = metadata_col.type.type_name
    cache = _pending_schema_changes(autogen_context).extension_types
    if declaration not in cache:
        cache[declaration] = resolve_extension_type(
            connection, metadata_col.table.metadata, declaration,
        )
    resolved = cache[declaration]
    # Preserve the normal Alembic behavior for unknown, non-extension types.
    if resolved is None and isinstance(conn_col.type, sa.types.NullType):
        return PriorityDispatchResult.CONTINUE
    reflected = Runner._postgres_column(connection, tname, cname, schema)
    if reflected is None:
        return PriorityDispatchResult.CONTINUE
    # Keep the display form for downgrade SQL only. Two equivalent type
    # declarations can have entirely different spellings or default modifiers.
    alter_column_op.existing_type = CustomSQLAlchemyType(reflected.type_name)
    if resolved is not None:
        changed = (reflected.atttypid, reflected.atttypmod) != (resolved.oid, resolved.modifier)
    else:
        changed = Runner._normalize_postgres_type(reflected.type_name) != Runner._normalize_postgres_type(declaration)
    if changed:
        alter_column_op.modify_type = metadata_col.type
    return PriorityDispatchResult.STOP


@ comparators.dispatch_for(
    "column",
    priority=DispatchPriority.FIRST,
    subgroup="server_default",
)
def _skip_computed_server_default(
    autogen_context: AutogenContext,
    alter_column_op: alembicops.AlterColumnOp,
    schema,
    tname: str,
    cname: str,
    conn_col: sa.Column | None,
    metadata_col: sa.Column | None,
) -> PriorityDispatchResult:
    if (
        conn_col is not None
        and isinstance(conn_col.server_default, sa.Computed)
    ) or (
        metadata_col is not None
        and isinstance(metadata_col.server_default, sa.Computed)
    ):
        return PriorityDispatchResult.STOP
    return PriorityDispatchResult.CONTINUE


@ comparators.dispatch_for("table", priority=DispatchPriority.LAST)
def _compare_server_default_nullable(
    autogen_context: AutogenContext,
    modify_table_ops: alembicops.ModifyTableOps,
    schema,
    tname: str,
    conn_table: sa.Table | None,
    metadata_table: sa.Table,
):
    if conn_table is None or metadata_table is None:
        return

    for i in range(len(modify_table_ops.ops)):
        op = modify_table_ops.ops[i]
        if not isinstance(op, alembicops.AlterColumnOp):
            continue


        # changing server default to non-null value
        if op.modify_nullable is False and op.modify_server_default is not False and op.modify_server_default is not None:
            raise ValueError(
                """
                Can't effectively do this in one step. Have to break this into 2 steps:
                1. set the server_default to new value, run codegen
                2. change nullable to False, run codegen
                """
            )

        
