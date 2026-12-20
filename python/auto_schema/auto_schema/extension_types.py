"""Read-only resolution of types owned by declared PostgreSQL extensions."""

import re
from typing import NamedTuple

import sqlalchemy as sa

_IDENTIFIER = r'"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*'
_OBJECT = rf'(?:(?P<schema>{_IDENTIFIER})\.)?(?P<name>{_IDENTIFIER})'
_TYPE = re.compile(
    _OBJECT + r'(?P<modifiers>\([^()]*\))?(?P<arrays>(?:\[\])*)'
)


def _identifier(name):
    if name is None:
        return None
    if name.startswith('"'):
        return name[1:-1].replace('""', '"')
    return name.lower()


def operator_class_matches(expected, namespace, name):
    match = re.fullmatch(_OBJECT, expected)
    return bool(
        match and _identifier(match["name"]) == name
        and _identifier(match["schema"]) in (None, namespace)
    )


class ExtensionType(NamedTuple):
    schema: str
    oid: int
    modifier: int


def _modifier_arguments(modifiers: str) -> list[str]:
    # PostgreSQL < 17 has no to_regtypemod. Use the existing PostgreSQL parser
    # for identifier folding, quoting and numeric constants. Only values are
    # passed to the server, never the input SQL or an arbitrary expression.
    from postgast import parse

    stmt = parse("SELECT NULL::ent_type" + modifiers).stmts[0].stmt.select_stmt
    nodes = stmt.target_list[0].res_target.val.type_cast.type_name.typmods
    args = []
    for node in nodes:
        fields = node.column_ref.fields
        if len(fields) == 1 and fields[0].HasField("string"):
            args.append(fields[0].string.sval)
        elif node.a_const.HasField("ival"):
            args.append(str(node.a_const.ival.ival))
        elif node.a_const.HasField("fval"):
            args.append(node.a_const.fval.fval)
        elif node.a_const.HasField("sval"):
            args.append(node.a_const.sval.sval)
        else:
            raise ValueError(f"unsupported PostgreSQL type modifiers {modifiers}")
    if not args:
        raise ValueError(f"invalid PostgreSQL type modifiers {modifiers}")
    return args


def _type_modifier(connection, row, modifiers):
    if not modifiers:
        return -1
    quote = connection.dialect.identifier_preparer.quote_identifier
    declared = f"{quote(row.nspname)}.{quote(row.typname)}{modifiers}"
    if connection.dialect.server_version_info >= (17,):
        # Native parsing also works when the role cannot call typmodin directly.
        return connection.execute(
            sa.text("SELECT pg_catalog.to_regtypemod(:declaration)"),
            {"declaration": declared},
        ).scalar_one()
    if not row.parser:
        raise ValueError(f"PostgreSQL type does not accept modifiers: {declared}")
    # Select the exact function registered on this type, including its schema
    # and argument type. Do not resolve it through the branch search_path.
    parser = f"{quote(row.parser_schema)}.{quote(row.parser)}"
    return connection.execute(
        sa.text(f"SELECT {parser}(CAST(:args AS pg_catalog.cstring[]))"),
        {"args": _modifier_arguments(modifiers)},
    ).scalar_one()


def resolve_extension_type(connection, metadata, type_name) -> ExtensionType | None:
    match = _TYPE.fullmatch(type_name)
    if not match or metadata is None:
        return None
    extensions = metadata.info.get("db_extensions", {}).get("public", [])
    names = [ext["name"].lower() for ext in extensions]
    if not names:
        return None

    row = _extension_type(connection, names, _identifier(match["name"]), _identifier(match["schema"]))
    if row is None:
        return None
    modifier = _type_modifier(connection, row, match["modifiers"])
    return ExtensionType(row.nspname, row.typarray if match["arrays"] else row.oid, modifier)


def _extension_type(connection, names, name, schema):
    # A legacy declaration may lack a namespace. Only a declared extension
    # member qualifies, even when another schema offers a type of the same name.
    return connection.execute(sa.text("""
        SELECT t.oid, t.typarray, t.typname, n.nspname,
               p.proname AS parser, pn.nspname AS parser_schema
        FROM pg_catalog.pg_type t
        JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
        JOIN pg_catalog.pg_depend d ON d.objid = t.oid
          AND d.classid = 'pg_catalog.pg_type'::regclass AND d.deptype = 'e'
          AND d.refclassid = 'pg_catalog.pg_extension'::regclass
        JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
        LEFT JOIN pg_catalog.pg_proc p ON p.oid = t.typmodin
        LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
        WHERE t.typname = :name AND lower(e.extname) = ANY(:extensions)
          AND n.nspname = COALESCE(:schema, n.nspname)
    """), {"name": name, "extensions": names, "schema": schema}).one_or_none()


def _operator_class_schema(connection, names, name, method):
    return connection.execute(sa.text("""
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
    """), {"name": name, "method": method, "extensions": names}).scalar_one_or_none()


def qualify_extension_reference(connection, locations, declaration, *, method=None):
    """Resolve only unqualified names or recorded origins of a declared extension."""
    match = re.fullmatch(_OBJECT, declaration) if method else _TYPE.fullmatch(declaration)
    if not match or not (names := locations.get(_identifier(match["schema"]))):
        return declaration
    name = _identifier(match["name"])
    if method:
        schema = _operator_class_schema(connection, names, name, method)
    else:
        row = _extension_type(connection, names, name, None)
        schema = row.nspname if row is not None else None
    if not schema:
        return declaration
    # Keep identifier quoting, type modifiers and array dimensions verbatim.
    quoted = connection.dialect.identifier_preparer.quote_identifier(schema)
    return f"{quoted}.{declaration[match.start('name'):]}"
