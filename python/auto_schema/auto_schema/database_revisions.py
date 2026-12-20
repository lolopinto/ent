"""Database-wide ownership for migration replay and history rewrites."""

import ast
import json
from contextlib import contextmanager
from pathlib import Path

from alembic.runtime.migration import MigrationContext
import sqlalchemy as sa

from . import compare


def _upgrade_calls(script, operation):
    # Inspect structured upgrade operations without executing migration code.
    tree = ast.parse(Path(script.path).read_bytes(), filename=script.path)
    for function in tree.body:
        if not isinstance(function, ast.FunctionDef) or function.name != "upgrade":
            continue
        for node in ast.walk(function):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                    and node.func.attr == operation):
                yield node


def _literal(call, position, keyword):
    arg = call.args[position] if len(call.args) > position else next(
        (kw.value for kw in call.keywords if kw.arg == keyword), None,
    )
    try:
        return ast.literal_eval(arg)
    except (ValueError, TypeError):
        return None


def _extension_creations(script):
    for call in _upgrade_calls(script, "create_db_extension"):
        declaration = _literal(call, 0, "extension")
        if not isinstance(declaration, dict) or not isinstance(declaration.get("name"), str):
            raise ValueError(f"cannot squash dynamic extension declaration in revision {script.revision}")
        yield declaration["name"].lower()


def _previous_locations(context, extensions):
    # A fresh branch can reference an old namespace before reaching the move.
    # Include later revisions even when replay stops at an intermediate head.
    names = {ext["name"].lower() for ext in extensions}
    locations: dict[str, list[str]] = {}
    for script in context.script.walk_revisions():
        # Alembic already loaded the modules. Avoid reopening every revision
        # in a long history when only a few contain structured moves.
        code = getattr(script.module.upgrade, "__code__", None)
        if code is None or "set_db_extension_schema" not in code.co_names:
            continue
        for call in _upgrade_calls(script, "set_db_extension_schema"):
            name = _literal(call, 0, "extension_name")
            origin = _literal(call, 1, "from_schema")
            if isinstance(origin, str) and isinstance(name, str) and name.lower() in names:
                locations.setdefault(origin, []).append(name.lower())
    return locations


def squash_extensions(command, target, metadata):
    """Find managed installations the replacement revision must provision."""
    managed = {
        ext["name"].lower() for ext in metadata.info.get("db_extensions", {}).get("public", [])
        if ext.get("provisioned_by") != "external"
    }
    if not managed:
        return set()
    removed = command.downgrade_revisions(target)
    removed_ids = {s.revision for s in removed}
    retained = [s for s in command.get_history() if s.revision not in removed_ids]
    if not retained:
        return managed
    # An old downgrade may leave an extension installed. Only restore creates
    # owned by this range, never add a DROP for an earlier revision's extension.
    creates = {name for s in removed for name in _extension_creations(s)} & managed
    if creates:
        creates.difference_update(name for s in retained for name in _extension_creations(s))
    return creates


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
    # Alembic also resolves aliases and prefixes. Neither is a stored revision ID.
    if invalid := set(heads) - scripts.keys():
        raise ValueError(f'unknown canonical heads in schema "{owner}": {sorted(invalid)}')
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
        yield {}
        return

    connection = context.connection
    # Finish validation before Alembic starts its per-revision transactions.
    with connection.begin():
        extensions = metadata.info.get("db_extensions", {}).get("public", [])
        if extensions:
            compare.validate_shared_extensions(extensions, compare._get_db_extensions(connection), branch)
        scripts = _database_scripts(context, branch)

    locations = _previous_locations(context, extensions) if extensions else {}

    # Keep Alembic responsible for traversal, merges and version rows. Only
    # replace the two callables on this command's loaded revision modules.
    originals = [(s.module, s.module.upgrade, s.module.downgrade) for s in scripts]
    try:
        for module, _, _ in originals:
            module.upgrade = module.downgrade = _already_applied
        yield locations
    finally:
        for module, upgrade, downgrade in originals:
            module.upgrade, module.downgrade = upgrade, downgrade
