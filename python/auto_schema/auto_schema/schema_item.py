import re
from contextlib import contextmanager
from contextvars import ContextVar

import sqlalchemy as sa
from sqlalchemy.sql.schema import Index
from sqlalchemy.types import UserDefinedType

from .extension_types import resolve_extension_type


# Legacy revisions store unqualified type names and index operator classes.
# Resolve only structured DDL on the migration connection, never raw SQL.
_migration_types: ContextVar[tuple[sa.Connection, sa.MetaData] | None] = ContextVar(
    "migration_types", default=None,
)


def _qualify_index(connection, index, extensions):
    options = index.dialect_options["postgresql"]
    for column, opclass in list(options["ops"].items()):
        if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_$]*", opclass):
            continue
        schema = connection.execute(sa.text("""
            SELECT DISTINCT n.nspname
            FROM pg_catalog.pg_opclass o
            JOIN pg_catalog.pg_am a ON a.oid = o.opcmethod
            JOIN pg_catalog.pg_namespace n ON n.oid = o.opcnamespace
            JOIN pg_catalog.pg_depend d ON d.objid = o.oid
              AND d.classid = 'pg_catalog.pg_opclass'::regclass AND d.deptype = 'e'
              AND d.refclassid = 'pg_catalog.pg_extension'::regclass
            JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
            WHERE o.opcname = :name AND a.amname = :method
              AND lower(e.extname) = ANY(:extensions)
        """), {"name": opclass.lower(), "method": (options["using"] or "btree").lower(),
               "extensions": extensions}).scalar_one_or_none()
        if schema:
            quoted = connection.dialect.identifier_preparer.quote_identifier(schema)
            options["ops"] = {**options["ops"], column: f"{quoted}.{opclass}"}


@contextmanager
def legacy_extension_ddl(connection, metadata):
    extensions = [ext["name"].lower() for ext in metadata.info.get("db_extensions", {}).get("public", [])]

    if not extensions or connection.dialect.name != "postgresql":
        yield
        return

    def qualify_index(conn, clause, multiparams, params, execution_options):
        if isinstance(clause, sa.schema.CreateIndex):
            _qualify_index(conn, clause.element, extensions)
        return clause, multiparams, params

    sa.event.listen(connection, "before_execute", qualify_index, retval=True)
    token = _migration_types.set((connection, metadata))
    try:
        yield
    finally:
        _migration_types.reset(token)
        sa.event.remove(connection, "before_execute", qualify_index)


class CustomSQLAlchemyType(UserDefinedType):
    cache_ok = True

    def __init__(self, type_name: str) -> None:
        self.type_name = type_name

    def get_col_spec(self, **kw) -> str:
        migration = _migration_types.get()
        if migration and "." not in self.type_name.split("(", 1)[0]:
            connection, metadata = migration
            resolved = resolve_extension_type(connection, metadata, self.type_name, for_ddl=True)
            if resolved:
                quoted = connection.dialect.identifier_preparer.quote_identifier(resolved.schema)
                return f"{quoted}.{self.type_name}"
        return self.type_name

    def __repr__(self) -> str:
        return f"CustomSQLAlchemyType({self.type_name!r})"


# simplified version
# postgresql_using
# posgresqql_using_internals
# need our own Index class because
class FullTextIndex(Index):

    def __init__(self, name: str, **kw) -> None:
        # TODO make column|columns required
        # not currently required because of _get_raw_db_indexes
        # we don't use it anyways so fine. just passed to super() because we need to pass something
        cols = ['id']
        info = kw.get('info', {})
        if 'columns' in info:
            cols = info.get('columns')
        elif 'column' in info:
            cols = [info.get('column')]
        super().__init__(name, *cols, **kw)
