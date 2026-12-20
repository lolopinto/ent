import uuid
from pathlib import Path
from textwrap import indent

import pytest
import sqlalchemy as sa
from alembic.operations import ops

from auto_schema import schema_item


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
    def test_pgvector_type_and_index_comparison(self, new_test_runner, empty_metadata, prefix):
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
            "embedding", schema_item.CustomSQLAlchemyType(prefix + "vector(6)"),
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
                    postgresql_ops={"embedding": f"{prefix}vector_{metric}_ops"},
                )
        r = new_test_runner(
            metadata, prev_runner=setup, args_override={"db_schema": "ent_feature"},
        )
        r.run()
        r.get_connection().commit()
        assert r.compute_changes() == []
        table.c.embedding.type = schema_item.CustomSQLAlchemyType(prefix + "vector(7)")
        change, = r.compute_changes()
        alter, = change.ops
        assert isinstance(alter, ops.AlterColumnOp)
        assert alter.modify_type.type_name == prefix + "vector(7)"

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

    def test_database_revisions_require_canonical_history_and_resources(self, new_test_runner, empty_metadata):
        owner = new_test_runner(empty_metadata)
        write_revision(owner, "shared", None,
                       'op.execute("CREATE SCHEMA common")\nop.execute("CREATE TABLE common.directory (id int)")',
                       'op.execute("DROP SCHEMA common CASCADE")')
        write_revision(owner, "local", "shared", 'op.execute("CREATE TABLE orders (id int)")',
                       'op.drop_table("orders")')
        manifest = Path(owner.get_schema_path()) / "database_revisions.json"
        manifest.write_text('{"revisions":["sha"]}')
        branch = new_test_runner(empty_metadata, prev_runner=owner, args_override={"db_schema": "feature"})
        with pytest.raises(ValueError, match="unknown database revisions"):
            branch.upgrade()
        manifest.write_text('{"revisions":["shared"],"requires":{"common":{"directory":["id"]}}}')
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
