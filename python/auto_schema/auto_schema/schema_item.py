import re
from contextlib import contextmanager
from contextvars import ContextVar
from typing import NamedTuple

import sqlalchemy as sa
from sqlalchemy.sql.schema import Index
from sqlalchemy.types import UserDefinedType


# Legacy revisions store unqualified type names and index operator classes.
# Resolve only structured DDL on the migration connection, never raw SQL.
_migration_types: ContextVar[tuple[sa.Connection, sa.MetaData] | None] = ContextVar(
    "migration_types", default=None,
)


def _qualify_index(connection, index, extensions):
    options = index.dialect_options["postgresql"]
    for column, opclass in list(options["ops"].items()):
        if not re.fullmatch(r"[a-z_][a-z0-9_]*", opclass):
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
        """), {"name": opclass, "method": options["using"] or "btree",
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


class ExtensionType(NamedTuple):
    schema: str
    formatted: str


def resolve_extension_type(connection, metadata, type_name) -> ExtensionType | None:
    # Match simple custom types with an optional schema, modifiers and arrays.
    match = re.fullmatch(
        r'(?:(?P<schema>"(?:[^"]|"")+"|[a-z_][a-z0-9_]*)\.)?'
        r'(?P<name>[a-z_][a-z0-9_]*)(?P<suffix>(?:\([^()]*\))?(?:\[\])*)',
        type_name,
    )
    if not match or metadata is None:
        return None
    extensions = metadata.info.get("db_extensions", {}).get("public", [])
    names = [ext["name"].lower() for ext in extensions]
    if not names:
        return None
    # Only qualify types owned by a declared extension, never a same-named
    # type found by searching arbitrary schemas.
    schema = match["schema"]
    if schema and schema.startswith('"'):
        schema = schema[1:-1].replace('""', '"')
    row = connection.execute(sa.text("""
        SELECT n.nspname, pg_catalog.format_type(t.oid, NULL) AS formatted
        FROM pg_catalog.pg_type t
        JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
        JOIN pg_catalog.pg_depend d ON d.objid = t.oid
          AND d.classid = 'pg_catalog.pg_type'::regclass AND d.deptype = 'e'
          AND d.refclassid = 'pg_catalog.pg_extension'::regclass
        JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
        WHERE t.typname = :name AND lower(e.extname) = ANY(:extensions)
          AND n.nspname = COALESCE(:schema, n.nspname)
    """), {"name": match["name"], "extensions": names, "schema": schema}).one_or_none()
    if row:
        return ExtensionType(row.nspname, row.formatted + match["suffix"])
    return None


class CustomSQLAlchemyType(UserDefinedType):
    cache_ok = True

    def __init__(self, type_name: str) -> None:
        self.type_name = type_name

    def get_col_spec(self, **kw) -> str:
        migration = _migration_types.get()
        if migration and "." not in self.type_name.split("(", 1)[0]:
            connection, metadata = migration
            resolved = resolve_extension_type(connection, metadata, self.type_name)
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
