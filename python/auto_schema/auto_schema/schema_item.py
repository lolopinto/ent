from contextlib import contextmanager
from contextvars import ContextVar
from copy import copy

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.sql.schema import Index
from sqlalchemy.types import UserDefinedType

from .extension_types import qualify_extension_reference


_migration_types: ContextVar[tuple[sa.Connection, dict[str | None, list[str]]] | None] = ContextVar(
    "migration_types", default=None,
)


@contextmanager
def extension_ddl(connection, metadata, previous_locations):
    extensions = [ext["name"].lower() for ext in metadata.info.get("db_extensions", {}).get("public", [])]
    if not extensions or connection.dialect.name != "postgresql":
        yield
        return

    # Legacy revisions used bare names. Only branch replay also supplies
    # historical namespaces. Canonical migrations perform the moves themselves.
    locations = {None: extensions, **previous_locations}

    def qualify_index(conn, clause, multiparams, params, execution_options):
        if isinstance(clause, sa.schema.CreateIndex):
            options = clause.element.dialect_options["postgresql"]
            method = (options["using"] or "btree").lower()
            ops = {
                col: qualify_extension_reference(conn, locations, name, method=method)
                for col, name in options["ops"].items()
            }
            if ops != options["ops"]:
                # Keep the original index reusable outside this migration.
                clause = copy(clause)
                clause.element = copy(clause.element)
                clause.element.dialect_options = {
                    **clause.element.dialect_options, "postgresql": {**options, "ops": ops},
                }
        return clause, multiparams, params

    sa.event.listen(connection, "before_execute", qualify_index, retval=True)
    token = _migration_types.set((connection, locations))
    try:
        yield
    finally:
        _migration_types.reset(token)
        sa.event.remove(connection, "before_execute", qualify_index)


def _migration_type(declaration: str) -> str:
    migration = _migration_types.get()
    if migration:
        connection, locations = migration
        return qualify_extension_reference(connection, locations, declaration)
    return declaration


# Reflected columns in historical downgrades use SQLAlchemy's native
# extension types. The PostgreSQL compiler also visits these inside ARRAY.
# Delegate to the original dialect visitors outside online migration scope.
@compiles(postgresql.CITEXT, "postgresql")
def _compile_citext(type_, compiler, **kw):
    return _migration_type(compiler.visit_CITEXT(type_, **kw))


@compiles(postgresql.HSTORE, "postgresql")
def _compile_hstore(type_, compiler, **kw):
    return _migration_type(compiler.visit_HSTORE(type_, **kw))


class CustomSQLAlchemyType(UserDefinedType):
    cache_ok = True

    def __init__(self, type_name: str) -> None:
        self.type_name = type_name

    def get_col_spec(self, **kw) -> str:
        return _migration_type(self.type_name)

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
