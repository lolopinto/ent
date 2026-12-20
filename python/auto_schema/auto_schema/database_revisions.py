"""Database prerequisites for an Alembic command running in a branch."""

from contextlib import contextmanager
import json

from alembic.runtime.migration import MigrationContext
import sqlalchemy as sa

from . import compare


def _database_scripts(context, branch):
    path = context.config.attributes.get("database_revisions")
    if path is None or not path.exists():
        return []
    manifest = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict) or set(manifest) - {"schema", "revisions", "requires"}:
        raise ValueError("invalid database_revisions.json")
    owner = manifest.get("schema", "public")
    revisions = manifest.get("revisions")
    if not isinstance(owner, str) or not owner or owner == branch:
        raise ValueError("database revisions require a separate owner schema")
    if not isinstance(revisions, list) or not revisions or not all(
        isinstance(rev, str) and rev for rev in revisions
    ) or len(set(revisions)) != len(revisions):
        raise ValueError("database_revisions.json requires a list of distinct revision IDs")

    # Resolve against the very same ScriptDirectory the command uses. A
    # prefix, alias, stale manifest or unrelated head must never skip work.
    scripts = {s.revision: s for s in context.script.walk_revisions()}
    unknown = set(revisions) - scripts.keys()
    if unknown:
        raise ValueError(f"unknown database revisions: {sorted(unknown)}")
    canonical = MigrationContext.configure(
        connection=context.connection, opts={"version_table_schema": owner},
    )
    heads = canonical.get_current_heads()
    applied = {s.revision for s in context.script.iterate_revisions(heads, "base")} if heads else set()
    missing = set(revisions) - applied
    if missing:
        raise ValueError(f'upgrade database schema "{owner}" first. Missing revisions: {sorted(missing)}')

    requires = manifest.get("requires", {})
    if not isinstance(requires, dict):
        raise ValueError("requires must map shared schemas to tables and columns")
    inspector = sa.inspect(context.connection)
    for schema, tables in requires.items():
        if not schema or schema == branch or not isinstance(tables, dict) or not tables:
            raise ValueError(f'invalid shared schema "{schema}"')
        for table, columns in tables.items():
            if not table or not isinstance(columns, list) or not all(isinstance(c, str) and c for c in columns):
                raise ValueError(f'invalid required columns for "{schema}.{table}"')
            if not inspector.has_table(table, schema=schema):
                raise ValueError(f'missing shared table "{schema}.{table}"')
            actual = {c["name"] for c in inspector.get_columns(table, schema=schema)}
            if absent := set(columns) - actual:
                raise ValueError(f'missing shared columns on "{schema}.{table}": {sorted(absent)}')
    return [scripts[rev] for rev in revisions]


def _already_applied(**kwargs):
    pass


@contextmanager
def branch_migrations(context, metadata):
    branch = context.opts.get("ent_dev_schema")
    if not branch:
        yield
        return

    connection = context.connection
    # Finish validation before Alembic starts its per-revision transactions.
    with connection.begin():
        extensions = metadata.info.get("db_extensions", {}).get("public", [])
        if extensions:
            compare.validate_shared_extensions(extensions, compare._get_db_extensions(connection), branch)
        scripts = _database_scripts(context, branch)

    # Keep Alembic responsible for traversal, merges and version rows. Only
    # replace the two callables on this command's loaded revision modules.
    originals = [(s.module, s.module.upgrade, s.module.downgrade) for s in scripts]
    try:
        for module, _, _ in originals:
            module.upgrade = module.downgrade = _already_applied
        yield
    finally:
        for module, upgrade, downgrade in originals:
            module.upgrade, module.downgrade = upgrade, downgrade
