import os
import py_compile
import subprocess
import sys
import uuid
from pathlib import Path
from textwrap import indent

import pytest
import sqlalchemy as sa
from alembic.operations import ops

from auto_schema import extension_types, schema_item


class TestPostgresDevSchema(object):
    @pytest.mark.parametrize("include_public", ["false", "true"])
    @pytest.mark.usefixtures("metadata_with_table")
    def test_compute_changes_empty_after_dev_schema_upgrade(
        self, new_test_runner, metadata_with_table, empty_metadata, include_public
    ):
        prev_runner = None
        if include_public == "true":
            prev_runner = new_test_runner(empty_metadata)
            prev_runner.get_connection().execute(
                sa.text("CREATE TABLE public.accounts (id INTEGER PRIMARY KEY)")
            )
            prev_runner.get_connection().commit()

        schema = f"ent_dev_test_{uuid.uuid4().hex[:8]}"
        r = new_test_runner(
            metadata_with_table,
            prev_runner=prev_runner,
            args_override={
                "db_schema": schema,
                "db_schema_include_public": include_public,
            },
        )

        r.run()
        r.get_connection().commit()

        assert r.compute_changes() == []

    @pytest.mark.parametrize("include_public", [False, True])
    def test_existing_extension_type_outside_search_path(
        self, new_test_runner, empty_metadata, include_public
    ):
        setup = new_test_runner(empty_metadata)
        conn = setup.get_connection()
        conn.execute(sa.text('CREATE SCHEMA "Shared Addons"'))
        conn.execute(sa.text('CREATE EXTENSION hstore WITH SCHEMA "Shared Addons"'))
        conn.execute(sa.text('CREATE TABLE "Shared Addons".private_records (id integer)'))
        conn.commit()

        metadata = sa.MetaData()
        metadata.info["db_extensions"] = {
            "public": [{"name": "hstore", "provisioned_by": "external",
                        "runtime_schemas": ["public"]}]
        }
        sa.Table("preferences", metadata, sa.Column(
            "attrs", schema_item.CustomSQLAlchemyType("hstore"),
        ))
        r = new_test_runner(
            metadata, prev_runner=setup,
            args_override={"db_schema": "ent_feature", "db_schema_include_public": include_public},
        )
        r.run()
        conn = r.get_connection()
        conn.commit()
        assert r.compute_changes() == []
        expected = "ent_feature"
        assert conn.scalar(sa.text("SHOW search_path")) == expected
        assert conn.scalar(sa.text("SELECT to_regclass('private_records')")) is None
        assert conn.scalar(sa.text("""
            SELECT a.atttypid = '"Shared Addons".hstore'::regtype
            FROM pg_catalog.pg_attribute a
            WHERE a.attrelid = 'ent_feature.preferences'::regclass AND a.attname = 'attrs'
        """))

    @pytest.mark.parametrize("prefix", ["", '"extensions".'])
    @pytest.mark.parametrize("type_name", ["vector", "VECTOR"])
    def test_pgvector_type_and_index_comparison(self, new_test_runner, empty_metadata, prefix, type_name):
        setup = new_test_runner(empty_metadata)
        conn = setup.get_connection()
        if not conn.scalar(sa.text("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'")):
            pytest.skip("pgvector is required")
        conn.execute(sa.text("CREATE SCHEMA extensions"))
        conn.execute(sa.text("CREATE EXTENSION vector WITH SCHEMA extensions"))
        conn.commit()

        metadata = sa.MetaData()
        metadata.info["db_extensions"] = {
            "public": [{"name": "vector", "provisioned_by": "external"}]
        }
        table = sa.Table("chunks", metadata, sa.Column(
            "embedding", schema_item.CustomSQLAlchemyType(prefix + type_name + "(6)"),
        ))
        # Older pgvector releases only provide IVFFlat. L2 is its default
        # operator class, which SQLAlchemy omits from reflected indexes.
        methods = conn.scalars(sa.text(
            "SELECT amname FROM pg_am WHERE amname IN ('ivfflat', 'hnsw')"
        )).all()
        assert "ivfflat" in methods
        for method in methods:
            for metric in ("cosine", "l2"):
                sa.Index(
                    f"{method}_{metric}_idx", table.c.embedding, postgresql_using=method,
                    postgresql_ops={"embedding": f"{prefix}{type_name}_{metric}_ops"},
                )
        r = new_test_runner(
            metadata, prev_runner=setup, args_override={"db_schema": "ent_feature"},
        )
        r.run()
        r.get_connection().commit()
        r.get_connection().exec_driver_sql("SET TRANSACTION READ ONLY")
        assert r.compute_changes() == []
        table.c.embedding.type = schema_item.CustomSQLAlchemyType(prefix + type_name + "(7)")
        change, = r.compute_changes()
        alter, = change.ops
        assert isinstance(alter, ops.AlterColumnOp)
        assert alter.modify_type.type_name == prefix + type_name + "(7)"

    @pytest.mark.parametrize("fallback", [False, True])
    def test_pgvector_type_and_index_comparison_after_move(self, new_test_runner, empty_metadata, fallback):
        owner = new_test_runner(empty_metadata)
        conn = owner.get_connection()
        if not conn.scalar(sa.text("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'")):
            pytest.skip("pgvector is required")
        conn.execute(sa.text('CREATE SCHEMA "Shared Addons"'))
        conn.commit()

        def model(schema):
            metadata = sa.MetaData()
            metadata.info["db_extensions"] = {"public": [
                {"name": "vector", "install_schema": schema, "provisioned_by": "ent"},
            ]}
            table = sa.Table("chunks", metadata, sa.Column(
                "embedding", schema_item.CustomSQLAlchemyType(f'"{schema}".vector(3)'),
            ))
            sa.Index("embedding_idx", table.c.embedding, postgresql_using="ivfflat",
                     postgresql_ops={"embedding": f'"{schema}".vector_cosine_ops'})
            return metadata

        initial = new_test_runner(model("public"), prev_runner=owner)
        initial.run()
        initial.get_connection().commit()
        first, = initial.cmd.get_heads()
        write_revision(initial, "move_vector", first,
                       """op.set_db_extension_schema("vector", "public", "Shared Addons")""",
                       """op.set_db_extension_schema("vector", "Shared Addons", "public")""")
        current = model("Shared Addons")
        moved = new_test_runner(current, prev_runner=initial)
        moved.upgrade()
        assert moved.compute_changes() == []
        branch = new_test_runner(current, prev_runner=moved, args_override={
            "db_schema": "feature", "db_schema_include_public": fallback,
        })
        branch.upgrade()
        assert branch.compute_changes() == []
        # Replay from a partial head and keep the shared installation intact.
        branch.downgrade("base", delete_files=False)
        branch.upgrade(first)
        assert branch.get_connection().scalar(sa.text("""
            SELECT a.atttypid = '"Shared Addons".vector'::regtype AND a.atttypmod = 3
            FROM pg_attribute a WHERE a.attrelid = 'feature.chunks'::regclass AND a.attname = 'embedding'
        """))
        branch.upgrade()
        assert branch.compute_changes() == []

    def test_read_only_modifier_resolution(self, new_test_runner, empty_metadata):
        # The ordinary PostgreSQL matrix has no PostGIS or vector packages.
        # Exercise the same modifier API on every supported server version.
        conn = new_test_runner(empty_metadata).get_connection()
        conn.commit()
        conn.exec_driver_sql("SET TRANSACTION READ ONLY")
        numeric = conn.exec_driver_sql("""
            SELECT t.typname, n.nspname, p.proname AS parser, pn.nspname AS parser_schema
            FROM pg_catalog.pg_type t
            JOIN pg_catalog.pg_namespace n ON t.typnamespace = n.oid
            JOIN pg_catalog.pg_proc p ON t.typmodin = p.oid
            JOIN pg_catalog.pg_namespace pn ON p.pronamespace = pn.oid
            WHERE t.oid = 'pg_catalog.numeric'::regtype
        """).one()
        for declaration in ("(8, 2)", "(08,2)", "(8,2)"):
            modifier = extension_types._type_modifier(conn, numeric, declaration)
            assert conn.scalar(sa.text(
                "SELECT pg_catalog.format_type('numeric'::regtype, :modifier)"
            ), {"modifier": modifier}) == "numeric(8,2)"
        assert extension_types._type_modifier(conn, numeric, None) == -1

    def test_extension_type_array_and_comparison_cache(self, new_test_runner, empty_metadata):
        setup = new_test_runner(empty_metadata)
        conn = setup.get_connection()
        conn.exec_driver_sql('CREATE SCHEMA "Shared Types"')
        conn.exec_driver_sql('CREATE EXTENSION hstore WITH SCHEMA "Shared Types"')
        metadata = sa.MetaData()
        metadata.info["db_extensions"] = {"public": [{"name": "hstore", "provisioned_by": "external"}]}
        table = sa.Table("prefs", metadata, *[
            sa.Column(col, schema_item.CustomSQLAlchemyType('"Shared Types".HSTORE[]'))
            for col in ("before", "after")
        ])
        branch = new_test_runner(metadata, prev_runner=setup, args_override={"db_schema": "feature"})
        branch.run()
        conn = branch.get_connection()
        conn.commit()
        conn.exec_driver_sql("SET TRANSACTION READ ONLY")
        lookups = []

        @sa.event.listens_for(conn, "before_cursor_execute")
        def record_lookup(connection, cursor, statement, parameters, context, executemany):
            if "t.typmodin" in statement:
                lookups.append(statement)

        assert branch.compute_changes() == []
        assert len(lookups) == 1
        assert branch.compute_changes() == []
        assert len(lookups) == 2
        table.c.before.type = schema_item.CustomSQLAlchemyType('"Shared Types".HSTORE')
        change, = branch.compute_changes()
        alter, = change.ops
        assert alter.column_name == "before"

    def test_postgis_type_modifiers(self, new_test_runner, empty_metadata):
        setup = new_test_runner(empty_metadata)
        conn = setup.get_connection()
        if not conn.scalar(sa.text("SELECT 1 FROM pg_available_extensions WHERE name = 'postgis'")):
            pytest.skip("PostGIS is required")
        conn.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public")
        metadata = sa.MetaData()
        metadata.info["db_extensions"] = {"public": [{"name": "postgis", "install_schema": "public"}]}
        column = sa.Column("location", schema_item.CustomSQLAlchemyType('"public".geography(Point)'))
        sa.Table("places", metadata, column)
        branch = new_test_runner(metadata, prev_runner=setup, args_override={"db_schema": "feature"})
        branch.run()
        conn = branch.get_connection()
        conn.commit()
        conn.exec_driver_sql("SET TRANSACTION READ ONLY")
        for args in ("Point", "Point, 4326", "Point,4326"):
            column.type = schema_item.CustomSQLAlchemyType(f'"public".geography({args})')
            assert branch.compute_changes() == []
        for args in ("Point,4269", "LineString,4326"):
            column.type = schema_item.CustomSQLAlchemyType(f'"public".geography({args})')
            change, = branch.compute_changes()
            alter, = change.ops
            assert isinstance(alter, ops.AlterColumnOp)
            assert alter.modify_type.type_name == column.type.type_name

    def test_compute_changes_empty_after_dev_schema_upgrade_with_extension_type(
        self, new_test_runner
    ):
        metadata = sa.MetaData()
        metadata.info["db_extensions"] = {
            "public": [
                {
                    "name": "hstore",
                    "provisioned_by": "ent",
                    "version": None,
                    "install_schema": None,
                    "runtime_schemas": ["public"],
                    "drop_cascade": False,
                }
            ]
        }
        sa.Table(
            "preferences",
            metadata,
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column(
                "attrs",
                schema_item.CustomSQLAlchemyType("hstore"),
                nullable=True,
            ),
            sa.PrimaryKeyConstraint("id", name="preferences_id_pkey"),
        )

        schema = f"ent_dev_test_{uuid.uuid4().hex[:8]}"
        r = new_test_runner(
            metadata,
            args_override={
                "db_schema": schema,
                "db_schema_include_public": "false",
            },
        )

        with pytest.raises(ValueError, match="not installed"):
            r.run()
        conn = r.get_connection()
        conn.execute(sa.text("CREATE EXTENSION hstore WITH SCHEMA public"))
        conn.commit()
        r.run()
        conn.commit()
        assert r.compute_changes() == []

    @pytest.mark.usefixtures("metadata_with_table")
    def test_dev_schema_sets_search_path_and_creates_tables(
        self, new_test_runner, metadata_with_table
    ):
        schema = f"ent_dev_test_{uuid.uuid4().hex[:8]}"
        r = new_test_runner(
            metadata_with_table,
            args_override={
                "db_schema": schema,
                "db_schema_include_public": "false",
            },
        )

        # search_path should start with the dev schema
        row = r.get_connection().execute(
            sa.text("SELECT current_schema() AS schema_name")
        ).first()
        assert row._asdict()["schema_name"] == schema
        # end the transaction started by the SELECT so we see tables created
        # by alembic on a different connection.
        r.get_connection().commit()

        # run migrations and ensure tables land in the dev schema
        r.run()
        # r.run() uses the runner connection for autogenerate which starts a
        # transaction; end it so we can see tables created by alembic.
        r.get_connection().commit()
        # validate via reflection using the runner connection (search_path is set)
        reflected = sa.MetaData()
        reflected.reflect(bind=r.get_connection())
        assert "accounts" in reflected.tables
        assert "alembic_version" in reflected.tables

    @pytest.mark.usefixtures("metadata_with_table")
    def test_include_public_true_does_not_skip_public_tables(
        self, new_test_runner, metadata_with_table, empty_metadata
    ):
        r_public = new_test_runner(empty_metadata)
        r_public.get_connection().execute(
            sa.text("CREATE TABLE public.accounts (id INTEGER PRIMARY KEY)")
        )
        r_public.get_connection().commit()

        schema = f"ent_dev_test_{uuid.uuid4().hex[:8]}"
        r = new_test_runner(
            metadata_with_table,
            prev_runner=r_public,
            args_override={
                "db_schema": schema,
                "db_schema_include_public": "true",
            },
        )

        row = r.get_connection().execute(
            sa.text("SELECT current_schema() AS schema_name")
        ).first()
        assert row._asdict()["schema_name"] == schema
        r.get_connection().commit()

        r.run()
        r.get_connection().commit()

        res = r.get_connection().execute(
            sa.text("SELECT to_regclass(:tbl) AS name"),
            {"tbl": f"{schema}.accounts"},
        ).first()
        assert res._asdict()["name"] is not None

    @pytest.mark.usefixtures("empty_metadata")
    def test_migrations_against_empty_skips_registry(self, new_test_runner, empty_metadata):
        schema = f"ent_dev_test_{uuid.uuid4().hex[:8]}"
        r = new_test_runner(
            empty_metadata,
            args_override={
                "db_schema": schema,
                "db_schema_include_public": "true",
            },
        )

        migrations, connection, _, _ = r.migrations_against_empty()
        assert migrations is not None
        connection.close()

    @pytest.mark.usefixtures("empty_metadata")
    @pytest.mark.parametrize("include_public", [False, True])
    def test_extension_defaults_respect_dev_schema_isolation(
        self, new_test_runner, empty_metadata, include_public
    ):
        empty_metadata.info["db_extensions"] = {
            "public": [
                {
                    "name": "vector",
                    "provisioned_by": "ent",
                    "version": None,
                    "install_schema": "public",
                    "runtime_schemas": ["public", "extensions"],
                    "drop_cascade": False,
                }
            ]
        }
        schema = f"ent_dev_test_{uuid.uuid4().hex[:8]}"
        r = new_test_runner(
            empty_metadata,
            args_override={
                "db_schema": schema,
                "db_schema_include_public": include_public,
            },
        )

        connection = r.get_connection()
        assert connection.scalar(sa.text("SHOW search_path")) == schema

    @pytest.mark.usefixtures("empty_metadata")
    def test_migrations_against_empty_ignores_extension_tables(
        self, new_test_runner, empty_metadata
    ):
        setup_runner = new_test_runner(empty_metadata)
        setup_runner.get_connection().execute(
            sa.text("CREATE TABLE public.geometry_columns (id INTEGER PRIMARY KEY)")
        )
        setup_runner.get_connection().commit()

        r = new_test_runner(empty_metadata, prev_runner=setup_runner)
        migrations, connection, _, _ = r.migrations_against_empty()
        assert migrations is not None
        connection.close()


class TestDevSchemaSQLite(object):
    def test_dev_schema_errors_on_sqlite(self, new_test_runner, empty_metadata):
        with pytest.raises(Exception, match="only supported for postgres"):
            new_test_runner(
                empty_metadata,
                args_override={"db_schema": "ent_dev_test_sqlite"},
            )


def write_revision(runner, revision, parent, upgrade, downgrade):
    versions = Path(runner.get_schema_path()) / "versions"
    versions.mkdir(exist_ok=True)
    (versions / f"{revision}.py").write_text(
        "from alembic import op\n"
        "import sqlalchemy as sa\n"
        "from auto_schema.schema_item import CustomSQLAlchemyType\n"
        f"revision = {revision!r}\ndown_revision = {parent!r}\n"
        f"def upgrade():\n{indent(upgrade, '    ')}\n"
        f"def downgrade():\n{indent(downgrade, '    ')}\n"
    )


class TestPostgresMigrationOwnership:
    @pytest.mark.parametrize("type_name", ["CITEXT", "HSTORE"])
    def test_restore_native_extension_columns(self, new_test_runner, empty_metadata, type_name):
        # SQLAlchemy reflects these as native types in generated downgrades.
        extension = type_name.lower()
        empty_metadata.info["db_extensions"] = {"public": [
            {"name": extension, "install_schema": "Shared Types", "provisioned_by": "external"}
        ]}
        owner = new_test_runner(empty_metadata)
        conn = owner.get_connection()
        conn.execute(sa.text('CREATE SCHEMA "Shared Types"'))
        conn.execute(sa.text(f'CREATE EXTENSION {extension} WITH SCHEMA "Shared Types"'))
        conn.commit()
        write_revision(owner, "initial", None, f"""
op.create_table("items", sa.Column("id", sa.Integer()),
    sa.Column("value", CustomSQLAlchemyType('"Shared Types".{extension}')))
""", 'op.drop_table("items")')
        write_revision(owner, "remove", "initial", 'op.drop_column("items", "value")', f"""
from sqlalchemy.dialects import postgresql
op.add_column("items", sa.Column("value", postgresql.{type_name}()))
op.add_column("items", sa.Column("values", postgresql.ARRAY(postgresql.{type_name}())))
""")
        branch = new_test_runner(empty_metadata, prev_runner=owner, args_override={"db_schema": "feature"})
        branch.upgrade()
        branch.downgrade("initial", delete_files=False)
        conn = branch.get_connection()
        assert conn.scalar(sa.text("SHOW search_path")) == "feature"
        assert conn.scalar(sa.text(f"""
            SELECT array_agg(atttypid ORDER BY attnum) =
                   ARRAY['"Shared Types".{extension}'::regtype::oid, '"Shared Types".{extension}[]'::regtype::oid]
            FROM pg_attribute WHERE attrelid = 'feature.items'::regclass AND attname IN ('value','values')
                   AND NOT attisdropped
        """))
        assert str(getattr(sa.dialects.postgresql, type_name)().compile(dialect=conn.dialect)) == type_name

    @pytest.mark.parametrize("fallback", [False, True])
    @pytest.mark.parametrize("public_head", ["initial", "latest"])
    def test_upgrade_failure_retry_and_downgrade(self, new_test_runner, empty_metadata, fallback, public_head):
        owner = new_test_runner(empty_metadata, args_override={"db_schema": "public"})
        write_revision(owner, "initial", None,
                       'op.execute("CREATE TABLE items (id integer PRIMARY KEY)")',
                       'op.drop_table("items")')
        write_revision(owner, "latest", "initial",
                       'op.execute("ALTER TABLE items ADD COLUMN note text")',
                       'op.drop_column("items", "note")')
        owner.upgrade(public_head)
        conn = owner.get_connection()
        conn.execute(sa.text("INSERT INTO public.items (id) VALUES (42)"))
        conn.execute(sa.text("CREATE INDEX permanent ON public.items(id)"))
        conn.commit()

        def shared_state():
            return conn.execute(sa.text("""
                SELECT version_num, 'public.items'::regclass::oid,
                       'public.permanent'::regclass::oid,
                       (SELECT json_agg(i)::text FROM public.items i)
                FROM public.alembic_version
            """)).one()

        before = shared_state()
        branch = new_test_runner(empty_metadata, prev_runner=owner, args_override={
            "db_schema": "feature", "db_schema_include_public": fallback,
        })
        branch.upgrade("initial")
        target = branch.get_connection()
        assert target.scalar(sa.text("SELECT version_num FROM feature.alembic_version")) == "initial"
        target.execute(sa.text("DROP TABLE feature.items"))
        target.commit()
        with pytest.raises(sa.exc.ProgrammingError, match="does not exist"):
            branch.upgrade()
        assert shared_state() == before
        assert target.scalar(sa.text("SELECT version_num FROM feature.alembic_version")) == "initial"
        target.execute(sa.text("CREATE TABLE feature.items (id integer PRIMARY KEY)"))
        target.commit()
        branch.upgrade()
        assert target.scalar(sa.text("SELECT version_num FROM feature.alembic_version")) == "latest"
        target.commit()
        branch.downgrade("base", delete_files=False)
        assert not target.scalar(sa.text("SELECT to_regclass('feature.items')"))
        assert shared_state() == before

    @pytest.mark.parametrize("head", ["123abc", "head", "unrelated"])
    def test_reject_non_exact_owner_heads(self, new_test_runner, empty_metadata, head):
        owner = new_test_runner(empty_metadata)
        write_revision(owner, "123abcdef789", None, 'op.execute("CREATE TABLE public.shared_records (id int)")', "pass")
        write_revision(owner, "234abcdef789", "123abcdef789", 'op.execute("CREATE TABLE items (id int)")', "pass")
        empty_metadata.info["shared_revisions"] = {"ids": ["123abcdef789"]}
        conn = owner.get_connection()
        conn.exec_driver_sql("CREATE TABLE public.alembic_version (version_num varchar(32) PRIMARY KEY)")
        conn.execute(sa.text("INSERT INTO public.alembic_version VALUES (:head)"), {"head": head})
        branch = new_test_runner(empty_metadata, prev_runner=owner, args_override={"db_schema": "feature"})
        with pytest.raises(ValueError, match="unknown canonical heads"):
            branch.upgrade()
        assert conn.exec_driver_sql("SELECT to_regclass('feature.items')").scalar() is None
        assert conn.exec_driver_sql("SELECT to_regclass('feature.alembic_version')").scalar() is None

    def test_branch_cannot_rewrite_history_without_shared_revisions(self, new_test_runner, empty_metadata):
        owner = new_test_runner(empty_metadata)
        write_revision(owner, "first", None, 'op.execute("CREATE TABLE items (id int)")', 'op.drop_table("items")')
        write_revision(owner, "last", "first", 'op.execute("CREATE TABLE orders (id int)")', 'op.drop_table("orders")')
        branch = new_test_runner(empty_metadata, prev_runner=owner, args_override={"db_schema": "feature"})
        branch.upgrade()
        conn = branch.get_connection()
        versions = Path(branch.get_schema_path()) / "versions"
        def files():
            return {path.name: path.read_bytes() for path in versions.glob("*.py")}
        original = files()
        for mode in ("2", "all"):
            with pytest.raises(ValueError, match="squash requires database scope"):
                branch.squash(mode)
            assert files() == original
            assert conn.exec_driver_sql("SELECT version_num FROM feature.alembic_version").scalar() == "last"
        with pytest.raises(ValueError, match="editing migration history"):
            branch.edit("head")
        conn.commit()
        branch.downgrade("base", delete_files=True)
        assert files() == original
        branch.upgrade()
        assert conn.exec_driver_sql("SELECT version_num FROM feature.alembic_version").scalar() == "last"

    @pytest.mark.parametrize("mode, prefix", [("all", None), ("2", None), ("2", "empty"), ("2", "owner")])
    def test_canonical_squash_replays_on_fresh_database(self, new_test_runner, empty_metadata, mode, prefix):
        # Compare against a database which already has the managed extension.
        comparison = new_test_runner(empty_metadata)
        comparison.get_connection().exec_driver_sql("CREATE EXTENSION hstore WITH SCHEMA public")
        comparison.get_connection().commit()
        metadata = sa.MetaData()
        metadata.info["db_extensions"] = {
            "public": [{"name": "hstore", "install_schema": "public", "provisioned_by": "ent"}]
        }
        sa.Table("items", metadata, sa.Column("attrs", schema_item.CustomSQLAlchemyType('"public".hstore')))
        sa.Table("orders", metadata, sa.Column("id", sa.Integer()))
        owner = new_test_runner(metadata, new_database=True)
        # Older downgrades sometimes leave the provisioned extension in place.
        create = 'op.create_db_extension({"name": "hstore", "install_schema": "public"})'
        if prefix:
            write_revision(owner, "start", None, create if prefix == "owner" else "pass", "pass")
        table = 'op.create_table("items", sa.Column("attrs", CustomSQLAlchemyType("public.hstore")))'
        write_revision(owner, "first", "start" if prefix else None,
                       table if prefix == "owner" else create + "\n" + table, 'op.drop_table("items")')
        write_revision(owner, "last", "first", 'op.create_table("orders",sa.Column("id",sa.Integer()))', 'op.drop_table("orders")')
        owner.upgrade()
        owner.squash(mode, database=comparison.engine.url.database)
        files = list((Path(owner.get_schema_path()) / "versions").glob("*.py"))
        assert len(files) == (2 if prefix else 1)
        assert sum(f.read_text().count("op.create_db_extension(") for f in files) == 1
        if prefix == "owner":
            assert all("drop_db_extension" not in f.read_text() for f in files)
        fresh = new_test_runner(metadata, new_database=True)
        versions = Path(fresh.get_schema_path()) / "versions"
        versions.mkdir(exist_ok=True)
        for script in files:
            (versions / script.name).write_bytes(script.read_bytes())
        fresh.upgrade()
        assert fresh.compute_changes() == []
        assert fresh.get_connection().exec_driver_sql("SELECT version_num FROM alembic_version").scalar() == "last"

    def test_unavailable_extension_stops_squash_before_downgrade(self, new_test_runner, empty_metadata):
        empty_metadata.info["db_extensions"] = {"public": [{"name": "ent_missing_package"}]}
        owner = new_test_runner(empty_metadata)
        write_revision(owner, "first", None, "pass", "pass")
        write_revision(owner, "last", "first", "pass", "pass")
        owner.upgrade()
        with pytest.raises(ValueError, match="ent_missing_package"):
            owner.squash("2")
        assert len(owner.cmd.get_history()) == 2
        assert owner.get_connection().exec_driver_sql("SELECT version_num FROM alembic_version").scalar() == "last"

    def test_partial_squash_checks_ownership_before_downgrade(self, new_test_runner, empty_metadata):
        empty_metadata.info["db_extensions"] = {"public": [{"name": "hstore"}]}
        owner = new_test_runner(empty_metadata)
        write_revision(owner, "start", None, "pass", "pass")
        write_revision(owner, "mid", "start",
                       'ext = {"name": "hstore"}\nop.create_db_extension(ext)', "pass")
        write_revision(owner, "last", "mid", "pass", "pass")
        owner.upgrade()
        with pytest.raises(ValueError, match="dynamic extension declaration in revision mid"):
            owner.squash("2")
        assert len(owner.cmd.get_history()) == 3
        assert owner.get_connection().exec_driver_sql("SELECT version_num FROM alembic_version").scalar() == "last"

    def test_standalone_shared_revisions(self, new_test_runner, empty_metadata):
        owner = new_test_runner(empty_metadata)
        directory = Path(owner.get_schema_path())
        write_revision(owner, "first", None, 'op.execute("CREATE TABLE public.directory (id int)")',
                       'op.execute("DROP TABLE public.directory")')
        write_revision(owner, "local", "first", 'op.execute("CREATE TABLE items (id int)")',
                       'op.drop_table("items")')
        source = directory / "schema.py"
        source.write_text("import sqlalchemy as sa\ndef get_metadata():\n    return sa.MetaData()\n")
        command = [sys.executable, "-c", "from auto_schema.cli import main; main()",
                   "-s", str(directory), "-e", owner.engine.url.render_as_string(hide_password=False)]

        def run(*args, error=None):
            result = subprocess.run([*command, *args], cwd=Path(__file__).parents[1],
                                    capture_output=True, text=True)
            if error:
                assert result.returncode != 0 and error in result.stderr, result.stderr
            else:
                assert result.returncode == 0, result.stderr

        old_config = directory / "database_revisions.json"
        old_config.write_text('{"revisions":["first"]}')
        run("--upgrade", "head", error="sharedRevisions")
        old_config.unlink()
        run("--upgrade", "head")
        # Codegen runs its first upgrade with the old schema.py still on disk.
        run("--db_schema", "feature", "--upgrade", "head", "--codegen_shared_revisions",
            '{"ids":["first"]}')
        source.write_text('import sqlalchemy as sa\ndef get_metadata():\n    metadata = sa.MetaData()\n'
                          '    metadata.info["shared_revisions"] = {"ids":["first"]}\n    return metadata\n')
        # A same-size regeneration within one timestamp tick can leave a valid
        # .pyc for different IDs. The CLI must read the generated source.
        valid = source.read_text()
        source.write_text(valid.replace("first", "stale"))
        py_compile.compile(str(source), doraise=True)
        timestamp = source.stat().st_mtime
        source.write_text(valid)
        os.utime(source, (timestamp, timestamp))
        run("--db_schema", "feature", "--downgrade", "base")
        run("--db_schema", "feature", "--upgrade", "head")
        conn = owner.get_connection()
        assert conn.exec_driver_sql("SELECT to_regclass('public.directory')").scalar() is not None
        assert conn.exec_driver_sql("SELECT to_regclass('feature.items')").scalar() is not None
        conn.commit()
        # Removing the declaration during codegen must also supersede the
        # previous schema.py. A current branch no longer needs the owner check.
        source.write_text(valid.replace("first", "stale"))
        run("--db_schema", "feature", "--upgrade", "head", error="unknown database revisions")
        run("--db_schema", "feature", "--upgrade", "head", "--codegen_shared_revisions", "null")
        source.write_text(valid)
        run("--squash", "all", error="sharedRevisions")
        run("--downgrade", "base")
        assert (directory / "versions" / "first.py").exists()
        assert (directory / "versions" / "local.py").exists()
        run("--db_schema", "feature", "--upgrade", "head", error="upgrade database schema")

    def test_database_revisions_require_canonical_history_and_resources(self, new_test_runner, empty_metadata):
        owner = new_test_runner(empty_metadata)
        write_revision(owner, "shared", None,
                       'op.execute("CREATE SCHEMA common")\nop.execute("CREATE TABLE common.directory (id int)")',
                       'op.execute("DROP SCHEMA common CASCADE")')
        write_revision(owner, "local", "shared", 'op.execute("CREATE TABLE orders (id int)")',
                       'op.drop_table("orders")')
        empty_metadata.info["shared_revisions"] = {"ids": ["sha"]}
        branch = new_test_runner(empty_metadata, prev_runner=owner, args_override={"db_schema": "feature"})
        with pytest.raises(ValueError, match="unknown database revisions"):
            branch.upgrade()
        empty_metadata.info["shared_revisions"] = {
            "ids": ["shared"], "requires": {"common": {"directory": ["id"]}},
        }
        with pytest.raises(ValueError, match="upgrade database schema"):
            branch.upgrade()

        owner = new_test_runner(empty_metadata, prev_runner=branch, args_override={"db_schema": "public"})
        owner.upgrade()
        conn = owner.get_connection()
        conn.execute(sa.text("INSERT INTO common.directory VALUES (7)"))
        conn.commit()
        branch = new_test_runner(empty_metadata, prev_runner=owner, args_override={"db_schema": "feature"})
        branch.upgrade()
        branch.downgrade("base", delete_files=True)
        assert conn.scalar(sa.text("SELECT id FROM common.directory")) == 7
        assert conn.scalar(sa.text("SELECT version_num FROM public.alembic_version")) == "local"
        assert conn.scalar(sa.text("SELECT to_regclass('feature.orders')")) is None
        branch.upgrade()
        conn.execute(sa.text("ALTER TABLE common.directory DROP COLUMN id"))
        conn.commit()
        with pytest.raises(ValueError, match="missing shared columns"):
            branch.upgrade()
        with pytest.raises(ValueError, match="offline migration"):
            branch.upgrade(sql=True)
        with pytest.raises(ValueError, match="squash"):
            branch.squash("all")

    @pytest.mark.parametrize("progressive", [True, False])
    def test_offline_export_checks_scope_before_opening_file(
        self, new_test_runner, empty_metadata, tmp_path, progressive,
    ):
        file = tmp_path / "export.sql"
        args = {} if progressive else {"sql": str(file)}

        def export(r):
            if progressive:
                r.progressive_sql(file=str(file))
            else:
                r.upgrade("base:heads", sql=str(file))

        owner = new_test_runner(empty_metadata)
        write_revision(owner, "initial", None, 'op.create_table("items", sa.Column("id", sa.Integer()))',
                       'op.drop_table("items")')
        for existing in (True, False):
            if existing:
                file.write_bytes(b"previous export\n")
            with pytest.raises(ValueError, match="offline migration"):
                export(new_test_runner(empty_metadata, prev_runner=owner,
                                       args_override={"db_schema": "feature", **args}))
            if existing:
                assert file.read_bytes() == b"previous export\n"
                file.unlink()
            else:
                assert not file.exists()

        export(new_test_runner(empty_metadata, prev_runner=owner,
                               args_override={"db_schema": "public", **args}))
        assert "CREATE TABLE items" in file.read_text()

    def test_only_redirect_members_of_the_moved_extension(self, new_test_runner, empty_metadata):
        empty_metadata.info["db_extensions"] = {"public": [
            {"name": "hstore", "install_schema": "shared"},
            {"name": "pg_trgm", "install_schema": "shared"},
        ]}
        owner = new_test_runner(empty_metadata)
        conn = owner.get_connection()
        conn.execute(sa.text('CREATE SCHEMA "Old Types"'))
        conn.execute(sa.text("CREATE SCHEMA shared"))
        conn.execute(sa.text("CREATE DOMAIN public.hstore AS text"))
        conn.commit()
        write_revision(owner, "initial", None, """
op.create_db_extension({"name": "hstore", "install_schema": "Old Types"})
op.create_db_extension({"name": "pg_trgm", "install_schema": "public"})
op.create_table("records",
    sa.Column("attrs", CustomSQLAlchemyType('"Old Types"."hstore"[]')),
    sa.Column("label", CustomSQLAlchemyType("public.hstore")))
""", 'op.drop_table("records")')
        write_revision(owner, "relocate", "initial", """
op.set_db_extension_schema(extension_name="hstore", from_schema="Old Types", to_schema="shared")
op.set_db_extension_schema("pg_trgm", "public", "shared")
""", """
op.set_db_extension_schema("pg_trgm", "shared", "public")
op.set_db_extension_schema("hstore", "shared", "Old Types")
""")
        owner.upgrade("initial")
        assert conn.scalar(sa.text("""SELECT to_regtype('"Old Types".hstore') IS NOT NULL"""))
        owner.upgrade()
        branch = new_test_runner(empty_metadata, prev_runner=owner, args_override={"db_schema": "feature"})
        branch.upgrade()
        # Public is also a historical location, but only for pg_trgm.
        assert branch.get_connection().scalar(sa.text("""
            SELECT array_agg(atttypid ORDER BY attnum) =
                   ARRAY['shared.hstore[]'::regtype::oid, 'public.hstore'::regtype::oid]
            FROM pg_attribute WHERE attrelid = 'feature.records'::regclass AND attnum > 0
        """))
        branch.downgrade("base", delete_files=False)
        assert conn.scalar(sa.text("SELECT to_regtype('shared.hstore') IS NOT NULL"))

    def test_legacy_mixed_revision_preserves_extension(self, new_test_runner, empty_metadata):
        owner = new_test_runner(empty_metadata)
        conn = owner.get_connection()
        conn.execute(sa.text('CREATE SCHEMA "Shared Addons"'))
        conn.execute(sa.text('CREATE EXTENSION pg_trgm WITH SCHEMA "Shared Addons"'))
        state = sa.text("SELECT oid, extversion, extnamespace FROM pg_extension WHERE extname = 'pg_trgm'")
        before = conn.execute(state).one()
        conn.commit()
        extension = {"name": "pg_trgm", "install_schema": "Shared Addons", "provisioned_by": "ent"}
        empty_metadata.info["db_extensions"] = {"public": [extension]}
        write_revision(owner, "mixed", None, """
op.create_db_extension({"name": "pg_trgm", "version": "invalid"})
op.update_db_extension("pg_trgm", "old", "invalid")
op.set_db_extension_schema("pg_trgm", "Shared Addons", "public")
op.create_table("documents", sa.Column("body", sa.Text()))
op.create_index("body_idx", "documents", ["body"], postgresql_using="gin", postgresql_ops={"body": "gin_trgm_ops"})
""", """
op.drop_table("documents")
op.drop_db_extension({"name": "pg_trgm", "drop_cascade": True})
""")
        branch = new_test_runner(empty_metadata, prev_runner=owner, args_override={"db_schema": "feature"})
        empty_metadata.info["db_extensions"]["public"] = []
        with pytest.raises(ValueError, match="declare shared"):
            branch.upgrade()
        empty_metadata.info["db_extensions"]["public"] = [extension]
        extension["install_schema"] = "public"
        with pytest.raises(ValueError, match="schema requires"):
            branch.upgrade()
        extension["install_schema"] = "Shared Addons"
        branch.upgrade()
        assert conn.scalar(sa.text("SELECT to_regclass('feature.body_idx')"))
        conn.commit()
        branch.downgrade("base", delete_files=False)
        assert conn.execute(state).one() == before
        ordinary = new_test_runner(empty_metadata, prev_runner=branch)
        assert ordinary.compute_changes() == []
