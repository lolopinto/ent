from argparse import Namespace
import io
import json
import os
import asyncio
import sys
from collections.abc import Mapping
from alembic.operations import Operations
from alembic.util.langhelpers import Dispatcher
from uuid import UUID
from functools import wraps

from .shared_revisions import squash_extensions
from .diff import Diff
from .clause_text import get_clause_text
from .clearable_string_io import ClearableStringIO
import sqlalchemy as sa
from sqlalchemy.sql.elements import TextClause
from sqlalchemy.engine.url import make_url

from alembic.autogenerate import produce_migrations
from alembic.autogenerate import RevisionContext
from alembic.autogenerate.api import AutogenContext
from alembic.autogenerate import render_python_code
from alembic.migration import MigrationContext
from alembic import context
from alembic.util.exc import CommandError
from alembic.script import ScriptDirectory

from sqlalchemy.dialects import postgresql
import alembic.operations.ops as alembicops
from typing import Any

from . import command
from . import config
from . import ops
from . import migration_ordering
from . import renderers
from . import compare
from . import ops_impl
from . import csv
from .schema_item import CustomSQLAlchemyType
from .util.os import delete_py_files


def _normalize_generated_file_text(contents: str) -> str:
    contents = contents.rstrip()
    if contents == "":
        return ""

    return "\n".join(line.rstrip() for line in contents.splitlines()) + "\n"


class Runner(object):
    # Dev schema isolation contract (Postgres only):
    # - default include_public = False (strict isolation)
    # - search_path set to dev schema only (public fallback is runtime-only)
    # - alembic reflection limited to dev schema when enabled
    # - registry writes are best-effort; skipped for empty-db compares
    def __init__(
        self,
        metadata,
        engine,
        connection,
        schema_path,
        args: Mapping[str, Any] | None = None,
    ):
        self.metadata = metadata
        self.schema_path = schema_path
        self.engine = engine
        self.connection = connection
        self.args: Mapping[str, Any] = args or {}

        config.metadata = self.metadata
        config.engine = self.engine
        config.connection = connection
        self.schema_name, self.include_public = Runner._resolve_schema_config(self.args)
        if self.schema_name:
            Runner.setup_schema(
                self.connection,
                self.schema_name,
                self.include_public,
            )
        config.schema_name = self.schema_name
        config.include_public = self.include_public

        self.mc = MigrationContext.configure(
            connection=self.connection,
            opts=Runner.get_opts(),
        )
        self.cmd = command.Command(
            self.connection, self.schema_path, has_shared_revisions="shared_revisions" in metadata.info,
        )
        
    @classmethod   
    def get_opts(cls, *, snapshot=False):
        # note that any change here also needs a comparable change in env.py
        # Dev schema compares use search_path with schema-less metadata. Setting
        # include_schemas would schema-qualify reflected tables and break matching.
        opts = {
                "compare_type": Runner.compare_type,
                "include_object": Runner.include_object,
                "include_name": Runner.include_name,
                "compare_server_default": Runner.compare_server_default,
                "transaction_per_migration": True,
                "render_item": Runner.render_item,
                "process_revision_directives": Runner.process_revision_directives,
            }
        if config.schema_name and not snapshot:
            opts["version_table_schema"] = config.schema_name
        if config.dev_schema() and not snapshot:
            opts["ent_dev_schema"] = config.dev_schema()
        return opts

    @staticmethod
    def process_revision_directives(context, revision, directives):
        for script in directives:
            for downgrade in script.downgrade_ops_list:
                migration_ordering.order_downgrade(downgrade)

    @staticmethod
    def _parse_bool(val):
        if val is None:
            return None
        if isinstance(val, bool):
            return val
        val = str(val).strip().lower()
        if val in ('1', 'true', 't', 'yes', 'y'):
            return True
        if val in ('0', 'false', 'f', 'no', 'n'):
            return False
        return None

    @staticmethod
    def _quote_ident(name: str) -> str:
        return '"' + name.replace('"', '""') + '"'

    @classmethod
    def _resolve_schema_config(
        cls, args: Mapping[str, Any] | None
    ) -> tuple[str | None, bool | None]:
        if os.getenv("NODE_ENV", "").strip().lower() == "production":
            return (None, None)
        if not args:
            return (None, None)
        schema = args.get("db_schema")
        include_public = cls._parse_bool(args.get("db_schema_include_public"))
        if schema and include_public is None:
            include_public = False
        return (schema, include_public)

    @classmethod
    def setup_schema(
        cls,
        connection,
        schema_name,
        include_public=False,
        touch_registry=True,
    ):
        if not schema_name:
            return

        dialect = connection.dialect.name
        if dialect == 'sqlite':
            raise Exception("dev branch schemas are only supported for postgres")
        if dialect != 'postgresql':
            raise Exception(f"dev branch schemas are only supported for postgres. got {dialect}")

        schema_ident = cls._quote_ident(schema_name)
        # Avoid schema creation inside any existing transaction by using
        # a separate autocommit connection when possible.
        try:
            engine = connection.engine
        except Exception:
            engine = None

        if engine is not None:
            with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as ddl_conn:
                ddl_conn.execute(sa.text(f"CREATE SCHEMA IF NOT EXISTS {schema_ident}"))
        else:
            connection.execute(sa.text(f"CREATE SCHEMA IF NOT EXISTS {schema_ident}"))

        # include_public is accepted for older callers. A missing branch table
        # must never redirect migration DDL or DML to a public table.
        connection.execute(sa.text(f"SET search_path TO {schema_ident}"))
        if connection.scalar(sa.text("SELECT pg_catalog.current_schema()")) != schema_name:
            raise ValueError(f'cannot select migration schema "{schema_name}"')
        if touch_registry and schema_name != "public":
            cls._touch_registry(connection, schema_name)

    @classmethod
    def _touch_registry(cls, connection, schema_name):
        if not schema_name:
            return
        branch = None

        def _apply_registry(conn):
            metadata = sa.MetaData()
            registry = sa.Table(
                "ent_dev_schema_registry",
                metadata,
                sa.Column("schema_name", sa.Text(), primary_key=True),
                sa.Column("branch_name", sa.Text()),
                sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
                sa.Column("last_used_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
                schema="public",
            )
            registry.create(conn, checkfirst=True)

            stmt = postgresql.insert(registry).values(
                schema_name=schema_name,
                branch_name=branch,
                created_at=sa.func.now(),
                last_used_at=sa.func.now(),
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=[registry.c.schema_name],
                set_={
                    "last_used_at": sa.func.now(),
                    "branch_name": stmt.excluded.branch_name,
                },
            )
            conn.execute(stmt)

        # Avoid holding locks on the caller's connection/transaction; use autocommit if possible.
        try:
            engine = connection.engine
        except Exception:
            engine = None
        try:
            if engine is not None:
                with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as reg_conn:
                    _apply_registry(reg_conn)
            else:
                _apply_registry(connection)
        except Exception as exc:
            # registry writes are best-effort; don't fail schema setup if public is locked down
            if os.getenv("ENT_DEV_SCHEMA_DEBUG") == "1":
                print(f"[auto_schema] registry update failed: {exc}", file=sys.stderr)
            return

    @classmethod
    def from_command_line(cls, metadata, args: Namespace):
        engine = sa.create_engine(args.engine)
        connection = engine.connect()
        metadata.bind = connection
        return Runner(metadata, engine, connection, args.schema, args=args.__dict__)

    @classmethod
    def fix_edges(cls, metadata, args):
        if not isinstance(args, Mapping):
            args = vars(args)
        connection = args.get("connection")
        if connection is None:
            engine = sa.create_engine(args["engine"])
            connection = engine.connect()

        schema, include_public = cls._resolve_schema_config(args)
        if schema:
            cls.setup_schema(
                connection,
                schema,
                include_public,
            )

        mc = MigrationContext.configure(
            connection=connection,
        )
        operations = Operations(mc)
        edges_map = metadata.info.setdefault("edges", {})
        ops_impl.add_edges_from(operations, list(edges_map['public'].values()))

    @classmethod
    def exclude_tables(cls):
        # prevent default POSTGIS tables from affecting this
        base = "geography_columns,geometry_columns,raster_columns,raster_overviews,spatial_ref_sys,ent_dev_schema_registry"
        if config.schema_name:
            return f"{base},alembic_version"
        return base

    @classmethod
    def compare_type(cls, context, inspected_column, metadata_column, inspected_type, metadata_type):
        # return False if the metadata_type is the same as the inspected_type
        # or None to allow the default implementation to compare these
        # types. a return value of True means the two types do not
        # match and should result in a type change operation.

        # print(context, inspected_column, metadata_column, inspected_type, metadata_type, type(inspected_type), type(metadata_type))

        if isinstance(metadata_type, CustomSQLAlchemyType):
            if context.connection.dialect.name != 'postgresql':
                return True

            # Compare all custom PostgreSQL types in the column comparator.
            # Alembic skips this hook entirely when reflection returns NullType.
            return None

        # going from VARCHAR to Text is accepted && makes sense and we should accept that change.
        if isinstance(inspected_type, sa.VARCHAR) and isinstance(metadata_type, sa.Text):
            return True

        # going from Date() to TIMESTAMP is accepted && makes sense and we should accept that change.
        # TODO: we should allow going from all less-precise to more-precise since we're not losing any information
        if isinstance(inspected_type, sa.Date) and isinstance(metadata_type, sa.TIMESTAMP):
            return True

        return False

    @classmethod
    def _normalize_postgres_type(cls, type_name: str) -> str:
        return " ".join(str(type_name).strip().lower().split())

    @classmethod
    def _get_reflected_postgres_column_type(cls, connection, table_name: str, column_name: str, schema: str | None):
        row = cls._postgres_column(connection, table_name, column_name, schema)
        return row.type_name if row else None

    @staticmethod
    def _postgres_column(connection, table_name, column_name, schema):
        return connection.execute(
            sa.text(
                """
                SELECT a.atttypid, a.atttypmod, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type_name
                FROM pg_catalog.pg_attribute AS a
                JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
                JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
                WHERE c.relname = :table_name
                  AND a.attname = :column_name
                  AND a.attnum > 0
                  AND NOT a.attisdropped
                  AND n.nspname = COALESCE(:schema_name, current_schema())
                """
            ),
            {
                "table_name": table_name,
                "column_name": column_name,
                "schema_name": schema,
            },
        ).fetchone()

    @classmethod
    def include_object(cls, object, name, type, reflected, compare_to):
        if config.schema_name and reflected:
            schema = getattr(object, "schema", None)
            if schema is None:
                table = getattr(object, "table", None)
                if table is not None:
                    schema = getattr(table, "schema", None)
            if schema is not None and schema != config.schema_name:
                return False
        exclude_tables = Runner.exclude_tables().split(',')

        if type == "table" and name in exclude_tables:
            return False
        else:
            return True

    @classmethod
    def include_name(cls, name, type, parent_names):
        if not config.schema_name:
            return True
        if type == "schema":
            return name is None or name == config.schema_name
        schema = None
        if parent_names:
            schema = parent_names.get("schema_name") or parent_names.get("schema")
        if schema is not None and schema != config.schema_name:
            return False
        return True

    @classmethod
    def convert_postgres_boolean(cls, metadata_default):
        boolean_map = {
            'true': 'true',
            't': 'true',
            'y': 'true',
            'yes': 'true',
            'TRUE': 'true',
            '1': 'true',
            'false': 'false',
            'f': 'false',
            'n': 'false',
            'no': 'false',
            'FALSE': 'false',
            '0': 'false',
        }
        # postgres is very liberal about what it allows for boolean values so support that here
        if metadata_default in boolean_map:
            return boolean_map[metadata_default]
        return metadata_default

    @classmethod
    def compare_server_default(cls, context, inspected_column, metadata_column, inspected_default, metadata_default, rendered_metadata_default):
        # let's just do simple comparison for now.
        # Things may get more complicated in the future but this works for now

        new_inspected_default = get_clause_text(
            inspected_default, inspected_column.type)
        new_metadata_default = get_clause_text(
            metadata_default, metadata_column.type)
        if isinstance(metadata_column.type, sa.Boolean):
            new_inspected_default = cls.convert_postgres_boolean(
                new_inspected_default)
            new_metadata_default = cls.convert_postgres_boolean(
                new_metadata_default)


        if isinstance(metadata_column.type, postgresql.JSON) or isinstance(metadata_column.type, postgresql.JSONB):
            if (new_inspected_default is None and new_metadata_default is not None) or (new_inspected_default is not None and new_metadata_default is None):
                return True
            return json.loads(new_inspected_default) != json.loads(new_metadata_default)

        if new_inspected_default != new_metadata_default:
            # specific case. not sure why this is needed
            # can be generalized at some point in the future
            if isinstance(new_inspected_default, str) and new_inspected_default.startswith("nextval") and metadata_default is None:
                return False
            return True
        return False

    @classmethod
    def render_item(cls, type_, item, autogen_context):
        def server_default():
            # For some reason, the default rendering is not doing this correctly, so we need to
            # customize the rendering so that this is handled correctly and it adds the sa.text part
            if isinstance(item, TextClause):
                return f"sa.text('{item.text}')"
            if isinstance(item, UUID):
                # quote as string so it's rendered correctly
                return f"'{str(item)}'"

            return False

        def enum():
            if isinstance(item, postgresql.ENUM):
                # render postgres with create_type=False so that the type is not automatically created
                # we want an explicit create type and drop type
                # which we apparently don't get by default
                return f"postgresql.ENUM({csv.render_list_csv(item.enums)}, name='{item.name}', create_type=False)"
            return False

        def custom_type():
            if isinstance(item, CustomSQLAlchemyType):
                return f"auto_schema.schema_item.CustomSQLAlchemyType({item.type_name!r})"
            return False

        if type_ == 'server_default':
            return server_default()
        if type_ == 'type':
            rendered = custom_type()
            if rendered is not False:
                return rendered
            return enum()

        return False

    def get_schema_path(self):
        return self.schema_path

    def get_metadata(self):
        return self.metadata

    def get_connection(self):
        return config.connection

    def _migration_context(self):
        opts = Runner.get_opts()
        opts["ent_squash_extensions"] = self.cmd.alembic_cfg.attributes.get("ent_squash_extensions")
        self.mc = MigrationContext.configure(
            connection=self.connection,
            opts=opts,
        )
        return self.mc

    def compute_changes(self):
        migrations = produce_migrations(
            self._migration_context(),
            config.metadata,
        )
        return migrations.upgrade_ops.ops

    @staticmethod
    def _deletion_target(context, changes):
        conn = context.connection
        heads = sorted(context.get_current_heads())
        database = conn.engine.url.database
        schema = ""
        if conn.dialect.name == "postgresql":
            database, schema = conn.exec_driver_sql(
                "SELECT pg_catalog.current_database(), pg_catalog.current_schema()"
            ).one()
            configured = context.opts.get("version_table_schema")
            if not schema or (configured and configured != schema):
                raise ValueError("could not verify the target PostgreSQL schema")
            # current_schema() only identifies the first search_path entry.
            # An unqualified DROP or DELETE can resolve a different namespace.
            relations = {"alembic_version"} if heads else set()
            for name, operations in changes.items():
                for op in operations:
                    if op["change"] in ("drop_table", "remove_edges", "remove_rows"):
                        relations.add(name)
                    if op["change"] in ("drop_index", "drop_full_text_index"):
                        relations.add(name)
                        if op.get("index"):
                            relations.add(op["index"])
            for name in sorted(relations):
                actual = conn.scalar(sa.text("""
                    SELECT n.nspname FROM pg_catalog.pg_class AS c
                    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
                    WHERE c.oid = pg_catalog.to_regclass(pg_catalog.quote_ident(:name))
                """), {"name": name})
                if actual != schema:
                    raise ValueError(f"relation {name!r} resolves to schema {actual!r}, expected {schema!r}")
        return {"database": database, "schema": schema, "heads": heads, "changes": changes}

    def deletion_plan(self):
        if sorted(self.mc.get_current_heads()) != sorted(self.cmd.get_heads()):
            raise ValueError("database and migration heads differ. Review pending migrations before deletion")
        changes = Diff(self.compute_changes()).changes()
        return self._deletion_target(self.mc, changes)

    @staticmethod
    def begin_deletion(context, expected):
        # Run on Alembic's actual DDL connection, in the transaction which
        # also advances alembic_version. SQLite's legacy mode skips BEGIN for DDL.
        conn = context.connection
        if conn.dialect.name == "sqlite" and not conn.connection.driver_connection.in_transaction:
            conn.exec_driver_sql("BEGIN IMMEDIATE")
        if Runner._deletion_target(context, expected["changes"]) != expected:
            raise ValueError("migration target no longer matches the approved deletion")
        if conn.dialect.name == "postgresql":
            conn.execute(sa.text(
                "SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(:schema), true)"
            ), {"schema": expected["schema"]})

    def apply_deletion(self, expected):
        # Ordinary codegen may upgrade an out-of-date database and retry.
        # Deletion must only apply the one revision the user approved.
        if not expected.get("changes") or self.deletion_plan() != expected:
            raise ValueError("deletion target or changes no longer match the approved plan")
        # compare_edges reads assoc_edge_config. Release the comparison's
        # AccessShareLock before Alembic tries to drop it on another connection.
        self.connection.rollback()

        def verify(context, revision, directives):
            script, = directives
            changes = Diff(script.upgrade_ops.ops).changes()
            if self._deletion_target(context, changes) != expected:
                raise ValueError("generated migration differs from the approved deletion")
            if migration_ordering.contains_concurrent_index(script.upgrade_ops):
                raise ValueError("deletion cannot run concurrent index changes outside its transaction")

        message = "\n".join(change["desc"] for ops in expected["changes"].values() for change in ops)
        self.cmd.apply_deletion(message, expected, verify)

    # sql used for debugging in tests
    def run(self, sql=False):
        diff = self.compute_changes()

        if len(diff) == 0:
            return None
        else:
            return self._apply_changes(diff, sql=sql)

    def _apply_changes(self, diff, sql=False):
        # pprint.pprint(diff, indent=2, width=20)

        # migration_script = produce_migrations(self.mc, self.metadata)
        # print(render_python_code(migration_script.upgrade_ops))
        try:
            self.revision(diff)
        except CommandError as err:
            # expected when not up to date so let's make it up to date by upgrading
            if str(err) == "Target database is not up to date.":
                pass
            else:
                raise err

        return self.upgrade(sql=sql)

    def revision_message(self, diff=None):
        if diff is None:
            migrations = produce_migrations(
                self._migration_context(),
                config.metadata,
            )
            diff = migrations.upgrade_ops.ops

        d = Diff(diff, group_by_table=False)
        changes = [c["desc"] for c in d.list_changes()]

        message = "\n".join(changes)
        return message

    def revision(self, diff=None, revision=None):
        # print(self.cmd.current())

        # if diff is None:
        #   diff = self.compute_changes()

        message = self.revision_message(diff)

        self.cmd.revision(message, revision=revision)

        # understand diff and make changes as needed
        # pprint.pprint(migrations, indent=2, width=30)

    def explicit_revision(self, message):
        return self.cmd.revision(message, autogenerate=False)

    def upgrade(self, revision='heads', sql=False, *, file=None):
        if sql and file is None:
            destination = sql if isinstance(sql, str) else self.args.get("sql")
            if isinstance(destination, str) and destination.lower() != "true":
                file = destination
        return self.cmd.upgrade(revision, sql=bool(sql), file=file)

    def downgrade(self, revision, delete_files):
        self.cmd.downgrade(revision, delete_files=delete_files)

    def history(self, verbose=False, last=None, rev_range=None):
        self.cmd.history(verbose=verbose, last=last, rev_range=rev_range)

    def current(self):
        self.cmd.current()

    def show(self, revision):
        self.cmd.show(revision)

    def heads(self):
        self.cmd.heads()

    def branches(self):
        self.cmd.branches()

    def stamp(self, revision):
        self.cmd.stamp(revision)

    def edit(self, revision):
        self.cmd.edit(revision)

    def changes(self):
        diff = self.compute_changes()
        d = Diff(diff, group_by_table=True)
        print(json.dumps(d.changes()))

    def merge(self, revisions, message=None):
        self.cmd.merge(revisions, message=message)

    def _check_squash(self):
        if self.cmd.branch:
            raise ValueError("squash requires database scope. Disable dev schemas first")
        if self.cmd.has_shared_revisions:
            raise ValueError("squash requires a reviewed replacement history for sharedRevisions")

    def squash(self, squash, message=None, database=''):
        if squash == 'all':
            self.squash_all(message, database=database)
        else:
            self.squash_n(squash)
            
    def squash_n(self, squash):
        self._check_squash()
        squash = int(squash)
        if squash < 2:
            raise ValueError("squash needs to be an integer of at least 2")
        
        revision = None
        heads = self.cmd.get_heads()
        if len(heads) == 1:
            revision = heads[0]

        target = f"-{squash}"
        # Work out ownership before any downgrade or revision deletion.
        creates = squash_extensions(self.cmd, target, self.metadata)
        plan = compare.plan_squash_extensions(self.connection, self.metadata, creates)
        self.cmd.downgrade(target)
        attrs = self.cmd.alembic_cfg.attributes
        attrs["ent_squash_extensions"] = plan
        try:
            self.revision(revision=revision)
        finally:
            del attrs["ent_squash_extensions"]
        self.cmd.upgrade()
        
    def squash_all(self, message=None, database=''):
        self._check_squash()
        heads = self.cmd.get_heads()
        if len(heads) > 1:
            raise ValueError("cannot squash_all when there are multiple heads")
        
        revision = heads[0]
        
        location = self.cmd.alembic_cfg.get_main_option('version_locations')
        
        # Like a snapshot, a replacement baseline must provision every managed
        # extension even if the comparison database already contains it.
        migrations, connection, dialect, mc = self.migrations_against_empty(database=database, schema_sql=True)
        try:
            self._write_squash(message, revision, location, migrations, connection, dialect, mc)
        finally:
            connection.close()
            connection.engine.dispose()

    def _write_squash(self, message, revision, location, migrations, connection, dialect, mc):
        (custom_sql_upgrade_ops, custom_sql_downgrade_ops) = self._get_custom_sql(connection, dialect, as_ops=True)
        migrations.upgrade_ops.ops.extend(custom_sql_upgrade_ops)

        # in practice, shouldn't care about downgrade at this point since if you're doing this, you're past the point
        # of no return but doing it anyway for tests and completeness
        # reverse downgrade_ops
        migrations.downgrade_ops.ops.reverse()
        # reverse custom_sql
        custom_sql_downgrade_ops.reverse()
        # add reversed custom sql since we add them last
        migrations.downgrade_ops.ops.extend(custom_sql_downgrade_ops)
        
        # delete existing files
        asyncio.run(delete_py_files(location))

        message = message or "all the things"
        command_args = dict(
            message=message,
            autogenerate=False,
            sql=False,
            head="head",
            splice=False,
            branch_label=None,
            version_path=None,
            rev_id=revision,
            depends_on=None,
        )
        revision_context = RevisionContext(
            self.cmd.alembic_cfg,
            self.cmd.get_script_directory(),
            command_args,
        )
        migration_script = alembicops.MigrationScript(
            rev_id=revision,
            message=message,
            upgrade_ops=migrations.upgrade_ops,
            downgrade_ops=migrations.downgrade_ops,
            head="head",
            splice=False,
            branch_label=None,
            version_path=None,
            depends_on=None,
        )
        Runner.process_revision_directives(mc, None, [migration_script])
        # set up autogenerate code so it renders the migrations
        opts=Runner.get_opts()
        opts['sqlalchemy_module_prefix'] = 'sa.'
        opts['alembic_module_prefix'] = 'op.'
        opts['user_module_prefix'] = None
        opts['render_as_batch'] = False
        autogen_context = AutogenContext(
            mc, autogenerate=False,
            opts=opts,
        )
        revision_context._last_autogen_context = autogen_context

        migration_script._needs_render = True

        # writes the file and we can do something with the script if we want but we don't need to
        revision_context._to_script(migration_script)
        

    def _get_custom_sql(self, connection, dialect, as_buffer=False, as_ops=False) -> io.StringIO | tuple[list[alembicops.MigrateOperation], list[alembicops.MigrateOperation]]:
        if not as_ops ^ as_buffer:
            raise ValueError("must specify either as_buffer or as_ops")

        custom_sql_include_all = config.metadata.info.setdefault('custom_sql_include', {})
        custom_sql_exclude_all= config.metadata.info.setdefault('custom_sql_exclude', {})
        custom_sql_include_list = custom_sql_include_all.setdefault('public', [])
        custom_sql_exclude_list = custom_sql_exclude_all.setdefault('public', [])
        
        custom_sql_include = None
        custom_sql_exclude = None
        
        if len(custom_sql_include_list) > 0:
            custom_sql_include = set(custom_sql_include_list)
        if len(custom_sql_exclude_list) > 0:
            custom_sql_exclude = set(custom_sql_exclude_list)
            
        def is_custom_op(obj: ops.ExecuteSQL):
            return isinstance(obj, ops.ExecuteSQL) or isinstance(obj, alembicops.ExecuteSQLOp)

        def include_rev(name: str):
            if custom_sql_include is not None:
                return name in custom_sql_include
            if custom_sql_exclude is not None:
                return name not in custom_sql_exclude
            return True
     

        script_directory = self.cmd.get_script_directory()
        revs = script_directory.walk_revisions()
        
        # this is cleared after each upgrade
        temp_buffer = ClearableStringIO()

        # A snapshot describes a fresh database, independent of the source branch.
        opts = Runner.get_opts(snapshot=True)
        opts['as_sql'] = True
        opts['output_buffer'] = temp_buffer
        mc = MigrationContext.configure(
            connection=connection,
            dialect_name=dialect,
            opts=opts,
        )
        
        custom_sql_buffer = io.StringIO()

        # monkey patch the Dispatcher.dispatch method to know what's being changed/dispatched
        # for each upgrade path, we'll know what the last object was and can make decisions based on that
        
        last_ops = []

        def my_decorator(func):
            @wraps(func)
            def wrapper(self, *args, **kwargs):
                nonlocal last_ops
                last_ops.append(args[0])
                return func(self, *args, **kwargs)  
            return wrapper   
            
        Dispatcher.dispatch = my_decorator(Dispatcher.dispatch)

        # order is flipped, it goes from most recent to oldest
        # we want to go from oldest -> most recent 
        revs = list(revs)
        revs.reverse()

        upgrade_ops = []
        downgrade_ops = []
        with Operations.context(mc):
            for rev in revs:
                # run upgrade(), we capture what's being changed via the dispatcher and see if it's custom sql 
                rev.module.upgrade()

                header_written = False
                if include_rev(rev.revision):
                    # the number of ops should match the number of sql chunks written
                    # may eventually have ops that do more than 1 sql write and need to handle this differently???
                    assert len(last_ops) == temp_buffer.chunk_len()

                    for i in range(len(last_ops)):
                        op = last_ops[i]
                        if is_custom_op(op):
                            if as_buffer:
                                chunk = temp_buffer.get_chunk(i)
                                if not header_written:
                                    custom_sql_buffer.write(f"-- custom sql for rev {rev.revision}\n")
                                    header_written = True
                                    
                                # only write if chunk is custom op 
                                custom_sql_buffer.write(chunk)

                            if as_ops:
                                upgrade_ops.append(op)

                    last_ops = []


                    # run downgrade, capture what's being changed via the dispatcher and see if it's custom sql                        
                    rev.module.downgrade()
                    for op in last_ops:
                        if is_custom_op(op):
                            downgrade_ops.append(op)

                last_ops = []

                temp_buffer.clear()
        
        if as_ops:
            return (upgrade_ops, downgrade_ops)

        return custom_sql_buffer
    
    def migrations_against_empty(self, database='', *, schema_sql=False):
        raw_engine = self.args.get('engine', None)
        if raw_engine is None:
            raise ValueError("must specify engine")

        # use passed in database. make sure not None
        url = make_url(raw_engine).set(database=database or '')

        engine = sa.create_engine(url)
        connection = engine.connect()
        try:
            return self._compare_empty_database(connection, schema_sql)
        except BaseException:
            connection.close()
            engine.dispose()
            raise

    def _compare_empty_database(self, connection, schema_sql):
        dialect = connection.dialect.name
        if self.schema_name:
            Runner.setup_schema(
                connection,
                self.schema_name,
                self.include_public,
                touch_registry=False,
            )

        inspector = sa.inspect(connection)
        table_names = inspector.get_table_names(schema=self.schema_name or None)
        excluded_tables = set(Runner.exclude_tables().split(','))
        opts = Runner.get_opts()
        if schema_sql and dialect == "postgresql":
            # Extensions can own tables, including PostGIS's spatial_ref_sys.
            # Retain the existing DDL exclusions (including externally provisioned
            # seed tables) and additionally allow genuine extension members.
            members = connection.execute(sa.text("""
                SELECT c.relname
                FROM pg_catalog.pg_class c
                JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                JOIN pg_catalog.pg_depend d ON d.objid = c.oid
                WHERE d.classid = 'pg_catalog.pg_class'::regclass
                  AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e'
                  AND c.relkind IN ('r', 'p', 'f')
                  AND CASE WHEN CAST(:schema AS text) IS NULL THEN pg_catalog.pg_table_is_visible(c.oid)
                           ELSE n.nspname = :schema END
            """), {"schema": self.schema_name or None})
            excluded_tables.update(members.scalars())
            opts["ent_schema_sql"] = True
            opts["include_name"] = lambda name, kind, parents: kind != "table" and Runner.include_name(name, kind, parents)
        table_names = [name for name in table_names if name not in excluded_tables]
        if len(table_names) != 0:
            raise Exception(
                "to compare from base tables, cannot have any tables in database. "
                f"have {len(table_names)}"
            )

        mc = MigrationContext.configure(
            connection=connection,
            dialect_name=dialect,
            opts=opts,
        )
        migrations = produce_migrations(mc, self.metadata)
        return (migrations, connection, dialect, mc)
                    
    # doesn't invoke env.py. completely different flow
    # progressive_sql and upgrade range do go through offline path
    def all_sql(self, file=None, database=''):
        (migrations, connection, dialect, mc) = self.migrations_against_empty(database=database, schema_sql=True)
    
        buffer = io.StringIO()
        if mc.opts.get("ent_schema_sql"):
            # Keep in sync with the one-time refresh in internal/db/db_schema.go.
            buffer.write("-- ent schema snapshot format: 2\n")

        # use different migrations context with as_sql so that we don't have issues
        # A snapshot describes a fresh database, independent of the source branch.
        opts = Runner.get_opts(snapshot=True)
        opts['as_sql'] = True
        opts['output_buffer'] = buffer
        mc2 = MigrationContext.configure(
            connection=connection,
            opts=opts
        )

        # let's do a consistent (not runtime dependent) sort of constraints by using name instead of _creation_order
        @property
        def sort_constraints_by_name(self):
            return sorted(self.constraints, key=lambda c: c.name)

        prev_sort = sa.Table._sorted_constraints
        sa.Table._sorted_constraints = sort_constraints_by_name

        def invoke(op):
            if isinstance(op, alembicops.OpContainer):
                for op2 in op.ops:
                    invoke(op2)
            else:
                operations.invoke(op)

        operations = Operations(mc2)

        try:
            # create alembic table to start
            mc2._version.create(bind=mc2.connection)

            # A snapshot needs the whole set to resolve dependencies on the
            # replay server. Bootstrap the block's language if explicitly managed.
            extensions = []
            remaining = []
            for op in migrations.upgrade_ops.ops:
                if isinstance(op, ops.CreateExtensionOp):
                    if op.extension["name"] == "plpgsql":
                        invoke(op)
                    extensions.append(op.extension)
                else:
                    remaining.append(op)
            if extensions:
                mc2.impl.static_output(ops_impl.snapshot_extension_sql(extensions))
            for op in remaining:
                invoke(op)

            custom_sql_buffer = self._get_custom_sql(connection, dialect, as_buffer=True)

            # add custom sql at the end
            custom_sql = custom_sql_buffer.getvalue()
            custom_sql_buffer.close()
            buffer.write(custom_sql)
            sql = _normalize_generated_file_text(buffer.getvalue())
        finally:
            # restore this
            sa.Table._sorted_constraints = prev_sort
            buffer.close()
            connection.close()
            connection.engine.dispose()

        if file is not None:
            with open(file, 'w') as f:
                f.write(sql)
        else:
            sys.stdout.write(sql)
        


    def progressive_sql(self, file=None):
        self.upgrade('base:heads', sql=True, file=file)
