from typing import Any

from . import ops
import uuid
from alembic.operations import Operations, MigrateOperation
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql
from sqlalchemy.sql.schema import Table
from sqlalchemy.sql.sqltypes import String
from auto_schema import config


# TODO sql_compiler SQLCompiler

# for scenarios where we just want to return exactly what was passed
# specific strings and don't need %r
# sa.sql.quoted_name may or may not do the same thing
class exact(object):

    def __init__(self, val) -> None:
        self.val = val


def _quote_ident(val: str) -> str:
    return '"' + val.replace('"', '""') + '"'


def _quote_literal(val: str) -> str:
    if "\\" in val:
        return "E'" + val.replace("\\", "\\\\").replace("'", "''") + "'"
    return "'" + val.replace("'", "''") + "'"


def _sql_version(val):
    # for sql mode, need to convert to values that can run from sql script
    match val:
        case None:
            return 'NULL'
        case True:
            return 'true'
        case False:
            return 'false'
        case exact():
            return val.val
        case _:
            return f"{val!r}"


# need to use manual insert statement because of sql mode
def _exec_insert_statement(
    operations: ops.Operations,
    table: sa.Table,
    data: list[dict] | dict,
    modify_fn=None,
    on_conflict_do_nothing=False,
):
    if not isinstance(data, list):
        data = [data]

    keys_init = False
    keys = []
    values = []
    for d in data:
        if modify_fn is not None:
            d = modify_fn(d)

        curr_values = []
        for k, v in d.items():
            # only need to do keys once
            if not keys_init:
                keys.append(k)
            curr_values.append(_sql_version(v))

        keys_init = True
        values.append(f"({', '.join(curr_values)})")

    keys_val = ", ".join(keys)
    vals = ",\n".join(values)
    stmt = f"INSERT INTO {table.name}({keys_val}) VALUES{vals}" 

    connection = operations.get_bind()
    dialect = connection.dialect.name

    if on_conflict_do_nothing is True and dialect == 'postgresql':
        stmt += " ON CONFLICT DO NOTHING"

    connection.execute(sa.text(stmt))


def date(operations: ops.Operations):
    connection = operations.get_bind()
    dialect = connection.dialect.name
    if dialect == 'postgresql':
        return exact("now() AT TIME ZONE 'UTC'")
    else:
        return exact('datetime()')


def _exec_delete_statement(operations: ops.Operations,
                           table: sa.Table,
                           pkeys: list[str],
                           data: list[Any],
                           ):

    connection = operations.get_bind()

    if len(pkeys) == 1:
        pkey = pkeys[0]
        keys = [row[pkey] for row in data]
        if len(keys) == 1:
            stmt = f"DELETE FROM {table.name} WHERE {pkey} = {_sql_version(keys[0])}"
        else:
            vals = ", ".join([_sql_version(key) for key in keys])
            stmt = f"DELETE FROM {table.name} WHERE {pkey} IN ({vals})"

        connection.execute(
            sa.text(stmt),
        )

    else:
        # multiple clauses. send a sql statement for each row
        for row in data:
            clauses = []
            for pkey in pkeys:
                clauses.append(f"{pkey} = {_sql_version(row[pkey])}")

            stmt = f"DELETE FROM {table.name} WHERE {' AND '.join(clauses)}"
            connection.execute(sa.text(stmt))


def _exec_update_statement(operations: ops.Operations,
                           table: sa.Table,
                           pkeys: list[str],
                           data: list[Any],
                           ):
    connection = operations.get_bind()

    for row in data:
        clauses = []
        values = []
        for pkey in pkeys:
            clauses.append(f"{pkey} = {_sql_version(row[pkey])}")

        for k, v in row.items():
            values.append(f"{k} = {_sql_version(v)}")

        stmt = f"UPDATE {table.name} SET {', '.join(values)} WHERE {' AND '.join(clauses)}"

        connection.execute(
            sa.text(stmt),
        )


def add_edges_from(operations: ops.Operations, edges):
    table = _get_table(operations)

    def modify_edge(edge):
        d = date(operations)
        edge['created_at'] = d
        edge['updated_at'] = d
        if isinstance(edge['edge_type'], postgresql.UUID) or isinstance(edge['edge_type'], uuid.UUID):
            edge['edge_type'] = str(edge['edge_type'])
        return edge

    _exec_insert_statement(operations, table, edges,
                           modify_edge, on_conflict_do_nothing=True)


@ Operations.implementation_for(ops.AddEdgesOp)
def add_edges(operations: ops.Operations, operation: ops.AddEdgesOp):
    add_edges_from(operations, operation.edges)


@ Operations.implementation_for(ops.RemoveEdgesOp)
def drop_edge(operations: ops.Operations, operation: ops.RemoveEdgesOp):
    table = _get_table(operations)
    _exec_delete_statement(operations, table, ['edge_type'], operation.edges)


@ Operations.implementation_for(ops.ModifyEdgeOp)
def modify_edge(operations: ops.Operations, operation: ops.ModifyEdgeOp):
    table = _get_table(operations)

    edge = operation.new_edge
    edge['updated_at'] = date(operations)

    _exec_update_statement(operations, table, ['edge_type'], [edge])


def _get_table(operations: ops.Operations, name: String = 'assoc_edge_config') -> sa.Table:
    table = None
    if config.metadata is not None:
        tables = [t for t in config.metadata.sorted_tables if t.name == name]
        if len(tables) == 1:
            return tables[0]

    table = operations.schema_obj.table(name)
    assert table is not None
    return table


@ Operations.implementation_for(ops.AddRowsOp)
def add_rows(operations: ops.Operations, operation: ops.AddRowsOp):
    table = _get_table(operations, name=operation.table_name)

    _exec_insert_statement(operations, table, operation.rows)


@ Operations.implementation_for(ops.RemoveRowsOp)
def remove_rows(operations: ops.Operations, operation: ops.RemoveRowsOp):
    table = _get_table(operations, name=operation.table_name)
    _exec_delete_statement(operations, table, operation.pkeys, operation.rows)


@ Operations.implementation_for(ops.ModifyRowsOp)
def modify_rows(operations: ops.Operations, operation: ops.ModifyRowsOp):
    table = _get_table(operations, operation.table_name)

    _exec_update_statement(operations, table, operation.pkeys, operation.rows)


@ Operations.implementation_for(ops.AlterEnumOp)
def alter_enum(operations: ops.Operations, operation: ops.AlterEnumOp):
    connection = operations.get_bind()
    if operation.before is None:
        connection.execute(
            sa.text(
                f"ALTER TYPE {operation.enum_name} ADD VALUE '{operation.value}'"
            )
        )
    else:
        connection.execute(
            sa.text(
                f"ALTER TYPE {operation.enum_name} ADD VALUE '{operation.value}' BEFORE '{operation.before}'"
            )
        )


@ Operations.implementation_for(ops.AddEnumOp)
def add_enum_type(operations: ops.Operations, operation: ops.AddEnumOp):
    values = ', '.join([_sql_version(v) for v in operation.values])
    stmt = f"CREATE TYPE {operation.enum_name} AS ENUM ({values})"
    connection = operations.get_bind()
    connection.execute(sa.text(stmt))


@ Operations.implementation_for(ops.DropEnumOp)
def drop_enum_type(operations: ops.Operations, operation: ops.DropEnumOp):
    stmt = f"DROP TYPE {operation.enum_name}"
    connection = operations.get_bind()
    connection.execute(sa.text(stmt))


@ Operations.implementation_for(ops.CreateFullTextIndexOp)
def create_full_text_index(operations: ops.Operations, operation: ops.CreateFullTextIndexOp):
    connection = operations.get_bind()
    index_name = operation.index_name
    table_name = operation.table_name
    info = operation.kw.get('info') or {}
    using = info.get('postgresql_using')
    using_internals = info.get('postgresql_using_internals')
    concurrently = info.get('postgresql_concurrently') is True
    where = info.get('postgresql_where')
    concurrently_sql = " CONCURRENTLY" if concurrently else ""
    where_sql = f" WHERE {where}" if where else ""
    connection.execute(
        sa.text(
            f"CREATE INDEX{concurrently_sql} {index_name} ON {table_name} USING {using} ({using_internals}){where_sql}"
        )
    )


def _shared_extension(operations, name):
    context = operations.get_context()
    if not context.opts.get("ent_dev_schema"):
        return False
    # Only the current declaration is validated at branch entry. Historical
    # versions and locations must never trigger changes to that installation.
    metadata = context.opts["target_metadata"]
    extensions = metadata.info.get("db_extensions", {}).get("public", [])
    if not any(ext["name"].lower() == name.lower() for ext in extensions):
        raise ValueError(f'declare shared db extension "{name}" before replaying this revision')
    return True


@Operations.implementation_for(ops.CreateExtensionOp)
def create_db_extension(
    operations: ops.Operations, operation: ops.CreateExtensionOp
):
    if _shared_extension(operations, operation.extension["name"]):
        return
    extension = operation.extension
    name = _quote_ident(extension["name"])
    stmt = f"CREATE EXTENSION IF NOT EXISTS {name}"
    with_clauses = []
    if (install_schema := extension.get("install_schema")) is not None:
        with_clauses.append(f"SCHEMA {_quote_ident(install_schema)}")
    if (version := extension.get("version")) is not None:
        with_clauses.append(f"VERSION {_quote_literal(version)}")
    if with_clauses:
        stmt = f"{stmt} WITH {' '.join(with_clauses)}"
    operations.get_bind().execute(sa.text(stmt))


def snapshot_extension_sql(extensions: list[dict[str, Any]]) -> str:
    """Resolve and install managed extensions together on the replay server."""
    # Keep both defaults and dependency order out of the generated file.
    def row(ext):
        values = (ext["name"], ext["version"], ext["install_schema"])
        return "(" + ", ".join("NULL" if v is None else _quote_literal(v) for v in values) + ")"

    rows = ",\n            ".join(row(ext) for ext in sorted(extensions, key=lambda e: e["name"]))
    body = f"""DECLARE
    req record;
    installed record;
    install_version text;
    deps name[];
    missing text;
    blocked text;
    progress boolean;
BEGIN
    LOOP
        progress := false;
        blocked := NULL;
        FOR req IN SELECT * FROM (VALUES
            {rows}
        ) AS requested(pkg, pin, dest) ORDER BY pkg COLLATE "C"
        LOOP
            SELECT e.extversion, n.nspname INTO installed
            FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
            WHERE e.extname = req.pkg;
            IF FOUND THEN
                IF (req.pin IS NOT NULL AND installed.extversion <> req.pin)
                    OR (req.dest IS NOT NULL AND installed.nspname <> req.dest) THEN
                    RAISE EXCEPTION USING MESSAGE = 'schema.sql requires db extension "' || req.pkg ||
                        '" version ' || coalesce(req.pin, 'any') || ' in schema ' || coalesce(req.dest, 'any'),
                        DETAIL = 'Installed version: ' || installed.extversion || ', schema: ' || installed.nspname;
                END IF;
                CONTINUE;
            END IF;

            SELECT v.version, v.requires INTO install_version, deps
            FROM pg_catalog.pg_available_extensions a JOIN pg_catalog.pg_available_extension_versions v
                ON v.name = a.name AND v.version = coalesce(req.pin, a.default_version)
            WHERE a.name = req.pkg;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING MESSAGE = 'Missing extension package ' || req.pkg ||
                    ' version ' || coalesce(req.pin, 'default');
            END IF;
            -- Earlier install scripts can have requirements absent from the final version.
            IF EXISTS (
                SELECT FROM pg_catalog.pg_extension_update_paths(req.pkg) p
                JOIN pg_catalog.pg_available_extension_versions v ON v.name = req.pkg AND v.version = p.source
                WHERE p.target = install_version AND p.path IS NOT NULL
                    AND NOT (v.requires <@ coalesce(deps, '{{}}'::name[]))
            ) THEN
                RAISE EXCEPTION USING MESSAGE = 'cannot verify installation prerequisites for ' ||
                    req.pkg || ' version ' || install_version;
            END IF;
            SELECT dep INTO missing FROM pg_catalog.unnest(deps) dep
            WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_extension e WHERE e.extname = dep)
            ORDER BY dep LIMIT 1;
            IF FOUND THEN
                blocked := pg_catalog.concat_ws(', ', blocked, req.pkg || ' requires ' || missing);
                CONTINUE;
            END IF;
            EXECUTE 'CREATE EXTENSION ' || pg_catalog.quote_ident(req.pkg) ||
                ' WITH VERSION ' || pg_catalog.quote_literal(install_version) ||
                coalesce(' SCHEMA ' || pg_catalog.quote_ident(req.dest), '');
            progress := true;
        END LOOP;
        -- Recheck newly installed extensions against the declared constraints.
        EXIT WHEN blocked IS NULL AND NOT progress;
        IF NOT progress THEN
            RAISE EXCEPTION USING MESSAGE = 'Missing or cyclic extension prerequisite: ' || blocked;
        END IF;
    END LOOP;
END"""
    tag = "ent"
    while f"${tag}$" in body:
        tag += "_"
    return f"DO ${tag}$\n{body}\n${tag}$;"


@Operations.implementation_for(ops.DropExtensionOp)
def drop_db_extension(
    operations: ops.Operations, operation: ops.DropExtensionOp
):
    if _shared_extension(operations, operation.extension["name"]):
        return
    stmt = f"DROP EXTENSION IF EXISTS {_quote_ident(operation.extension['name'])}"
    if operation.extension.get("drop_cascade") is True:
        stmt = f"{stmt} CASCADE"
    operations.get_bind().execute(sa.text(stmt))


@Operations.implementation_for(ops.UpdateExtensionOp)
def update_db_extension(
    operations: ops.Operations, operation: ops.UpdateExtensionOp
):
    if _shared_extension(operations, operation.extension_name):
        return
    stmt = (
        f"ALTER EXTENSION {_quote_ident(operation.extension_name)} "
        f"UPDATE TO {_quote_literal(operation.to_version)}"
    )
    operations.get_bind().execute(sa.text(stmt))


@Operations.implementation_for(ops.SetExtensionSchemaOp)
def set_db_extension_schema(
    operations: ops.Operations, operation: ops.SetExtensionSchemaOp
):
    if _shared_extension(operations, operation.extension_name):
        return
    stmt = (
        f"ALTER EXTENSION {_quote_ident(operation.extension_name)} "
        f"SET SCHEMA {_quote_ident(operation.to_schema)}"
    )
    operations.get_bind().execute(sa.text(stmt))


@ Operations.implementation_for(ops.DropFullTextIndexOp)
def create_full_text_index(operations: ops.Operations, operation: ops.DropFullTextIndexOp):
    connection = operations.get_bind()
    info = operation.kw.get('info') or {}
    concurrently = info.get('postgresql_concurrently') is True
    concurrently_sql = " CONCURRENTLY" if concurrently else ""
    connection.execute(
        sa.text(
            f"DROP INDEX{concurrently_sql} {operation.index_name}"
        )
    )


@ Operations.implementation_for(ops.ExecuteSQL)
def execute_sql(operations: ops.Operations, operation: ops.ExecuteSQL):
    connection = operations.get_bind()
    # TODO document exec_driver_sql for anyone who uses this?
    connection.execute(
        sa.text(
            operation.sql
        )
    )
