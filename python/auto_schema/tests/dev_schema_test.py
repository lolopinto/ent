import uuid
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
        expected = "ent_feature, public" if include_public else "ent_feature"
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
                    postgresql_ops={"embedding": f'"extensions".vector_{metric}_ops'},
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

        r.run()
        r.get_connection().commit()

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
        expected = f"{schema}, public" if include_public else schema
        assert connection.scalar(sa.text("SHOW search_path")) == expected
        with r.dev_schema_compare_search_path(connection):
            assert connection.scalar(sa.text("SHOW search_path")) == schema
        assert connection.scalar(sa.text("SHOW search_path")) == expected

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
