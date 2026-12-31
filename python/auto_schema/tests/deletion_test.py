from pathlib import Path
from unittest.mock import Mock

import pytest
import sqlalchemy as sa
from alembic.util.exc import CommandError

from auto_schema.command import RevisionPublicationError
from auto_schema.runner import Runner


def test_deletion_checks_heads_and_never_upgrades_pending_revisions(tmp_path):
    engine = sa.create_engine("sqlite:///" + str(tmp_path / "app.db"))
    original = sa.MetaData()
    sa.Table("users", original, sa.Column("id", sa.Integer, primary_key=True))
    sa.Table("contacts", original, sa.Column("id", sa.Integer, primary_key=True))
    with engine.connect() as conn:
        initial = Runner(original, engine, conn, str(tmp_path))
        initial.run()
        conn.execute(sa.text("insert into users values (1)"))
        conn.execute(sa.text("insert into contacts values (2)"))
        conn.commit()
        remaining = sa.MetaData()
        original.tables["users"].to_metadata(remaining)
        deletion = Runner(remaining, engine, conn, str(tmp_path))
        plan = deletion.deletion_plan()
        assert "contacts" in plan["changes"]
        deletion.cmd.revision = Mock(side_effect=CommandError("Target database is not up to date."))
        deletion.cmd.upgrade = Mock()
        with pytest.raises(CommandError, match="not up to date"):
            deletion.apply_deletion(plan)
        deletion.cmd.upgrade.assert_not_called()

        initial.explicit_revision("pending")
        with pytest.raises(ValueError, match="migration heads"):
            deletion.deletion_plan()
        with pytest.raises(ValueError, match="migration heads"):
            deletion.apply_deletion(plan)
        deletion.cmd.upgrade.assert_not_called()
        assert conn.scalar(sa.text("select id from users")) == 1
        assert conn.scalar(sa.text("select id from contacts")) == 2


def contacts():
    metadata = sa.MetaData()
    sa.Table("contacts", metadata, sa.Column("id", sa.Integer, primary_key=True))
    return metadata


class TestSQLiteDeletion:
    def test_unusable_revision_directory_prevents_drop(self, new_test_runner):
        # An adopted database can have tables but no version history.
        deletion = new_test_runner(sa.MetaData())
        conn = deletion.connection
        contacts().create_all(conn)
        conn.exec_driver_sql("INSERT INTO contacts VALUES (1)")
        conn.commit()
        plan = deletion.deletion_plan()
        assert not plan["heads"]
        versions = Path(deletion.schema_path) / "versions"
        versions.write_text("occupied")
        with pytest.raises(OSError, match="versions"):
            deletion.apply_deletion(plan)
        assert conn.scalar(sa.text("SELECT id FROM contacts")) == 1
        assert not deletion.mc.get_current_heads()
        assert versions.read_text() == "occupied"

    def test_committed_revision_can_be_recovered(self, new_test_runner, monkeypatch):
        initial = new_test_runner(contacts())
        initial.run()
        deletion = new_test_runner(sa.MetaData(), prev_runner=initial)
        plan = deletion.deletion_plan()
        with monkeypatch.context() as patch:
            patch.setattr(Path, "rename", Mock(side_effect=PermissionError("read only")))
            with pytest.raises(RevisionPublicationError, match="database migration succeeded"):
                deletion.apply_deletion(plan)
        head, = deletion.mc.get_current_heads()
        assert head not in plan["heads"]
        assert deletion.cmd.get_heads() == plan["heads"]
        schema = Path(deletion.schema_path)
        script, = (schema / ".ent").glob(f"delete-*/{head}_*.py")
        script.rename(schema / "versions" / script.name)
        assert deletion.cmd.get_heads() == [head]
        assert not sa.inspect(deletion.connection).has_table("contacts")

    def test_failed_version_update_rolls_back_drop(self, new_test_runner):
        initial = new_test_runner(contacts())
        initial.run()
        conn = initial.get_connection()
        conn.exec_driver_sql("INSERT INTO contacts VALUES (1)")
        conn.exec_driver_sql("""
            CREATE TRIGGER fail_stamp BEFORE UPDATE ON alembic_version
            BEGIN SELECT RAISE(ABORT, 'failed stamp'); END
        """)
        deletion = new_test_runner(sa.MetaData(), prev_runner=initial)
        plan = deletion.deletion_plan()
        with pytest.raises(sa.exc.IntegrityError, match="failed stamp"):
            deletion.apply_deletion(plan)
        conn.exec_driver_sql("DROP TRIGGER fail_stamp")
        conn.exec_driver_sql("INSERT INTO contacts VALUES (2)")
        conn.commit()
        retry = new_test_runner(contacts(), prev_runner=deletion)
        retry.upgrade()
        assert list(conn.scalars(sa.text("SELECT id FROM contacts ORDER BY id"))) == [1, 2]
        assert retry.cmd.get_heads() == plan["heads"]


class TestPostgresDeletion:
    @staticmethod
    def _limit_lock_wait(runner):
        # Bound the test if the comparison holds its own read lock during DDL.
        @sa.event.listens_for(runner.engine, "begin")
        def set_timeout(conn):
            conn.exec_driver_sql("SET LOCAL lock_timeout = '500ms'")

    def test_last_association(self, new_test_runner, metadata_with_inverse_edge):
        initial = new_test_runner(metadata_with_inverse_edge)
        initial.run()
        deletion = new_test_runner(sa.MetaData(), prev_runner=initial)
        self._limit_lock_wait(deletion)
        plan = deletion.deletion_plan()
        assert "assoc_edge_config" in plan["changes"]
        deletion.apply_deletion(plan)
        assert not sa.inspect(deletion.connection).has_table("assoc_edge_config")
        assert deletion.cmd.get_heads() == list(deletion.mc.get_current_heads())

    def test_failed_drop_is_never_replayed(self, new_test_runner):
        initial = new_test_runner(contacts())
        initial.run()
        conn = initial.get_connection()
        conn.exec_driver_sql("INSERT INTO contacts VALUES (1)")
        deletion = new_test_runner(sa.MetaData(), prev_runner=initial)
        self._limit_lock_wait(deletion)
        plan = deletion.deletion_plan()
        with initial.engine.connect() as reader:
            reader.exec_driver_sql("SELECT * FROM contacts")
            with pytest.raises(sa.exc.OperationalError, match="lock timeout"):
                deletion.apply_deletion(plan)
        conn.exec_driver_sql("INSERT INTO contacts VALUES (2)")
        conn.commit()
        retry = new_test_runner(contacts(), prev_runner=deletion)
        retry.upgrade()
        assert list(conn.scalars(sa.text("SELECT id FROM contacts ORDER BY id"))) == [1, 2]
        assert retry.cmd.get_heads() == plan["heads"]

    def test_search_path_fallback(self, new_test_runner):
        initial = new_test_runner(contacts())
        initial.run()
        conn = initial.get_connection()
        conn.exec_driver_sql("CREATE SCHEMA first_schema")
        conn.exec_driver_sql("SET search_path TO first_schema, public")
        conn.exec_driver_sql("ALTER TABLE public.alembic_version SET SCHEMA first_schema")
        deletion = Runner(sa.MetaData(), initial.engine, conn, initial.schema_path)
        assert conn.scalar(sa.text("SELECT current_schema()")) == "first_schema"
        with pytest.raises(ValueError, match="contacts"):
            deletion.deletion_plan()
        assert sa.inspect(conn).has_table("contacts", schema="public")

    def test_upgrade_rechecks_actual_namespace(self, new_test_runner, monkeypatch):
        initial = new_test_runner(contacts())
        initial.run()
        deletion = new_test_runner(sa.MetaData(), prev_runner=initial)
        plan = deletion.deletion_plan()
        upgrade = deletion.cmd.upgrade

        def change_path(*args, **kwargs):
            # Only the connection running the generated migration changes.
            with initial.engine.begin() as conn:
                conn.exec_driver_sql("CREATE SCHEMA other")
                conn.exec_driver_sql("CREATE TABLE other.contacts (id integer PRIMARY KEY)")
                conn.exec_driver_sql("INSERT INTO other.contacts VALUES (42)")

            @sa.event.listens_for(deletion.engine, "begin")
            def change_search_path(conn):
                conn.exec_driver_sql("SET LOCAL search_path TO other, public")

            return upgrade(*args, **kwargs)

        monkeypatch.setattr(deletion.cmd, "upgrade", change_path)
        with pytest.raises(ValueError, match="schema|target"):
            deletion.apply_deletion(plan)
        assert initial.connection.scalar(sa.text("SELECT id FROM other.contacts")) == 42
        assert sa.inspect(initial.connection).has_table("contacts", schema="public")
        assert initial.cmd.get_heads() == plan["heads"]

    def test_same_plan_in_different_schema_is_rejected(self, new_test_runner):
        public = new_test_runner(contacts())
        public.run()
        dev = {"db_schema": "ent_dev_delete_test"}
        branch = new_test_runner(contacts(), prev_runner=public, args_override=dev)
        branch.upgrade()
        preview = new_test_runner(sa.MetaData(), prev_runner=branch, args_override=dev)
        plan = preview.deletion_plan()
        assert plan["schema"] == dev["db_schema"]
        active = new_test_runner(sa.MetaData(), prev_runner=preview)
        public_plan = active.deletion_plan()
        assert public_plan["schema"] == "public"
        assert public_plan["changes"] == plan["changes"]
        with pytest.raises(ValueError, match="approved plan"):
            active.apply_deletion(plan)
        inspector = sa.inspect(active.get_connection())
        assert inspector.has_table("contacts", schema="public")
        assert inspector.has_table("contacts", schema=dev["db_schema"])
