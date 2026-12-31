from unittest.mock import Mock

import pytest
import sqlalchemy as sa
from alembic.util.exc import CommandError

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
        deletion.upgrade = Mock()
        with pytest.raises(CommandError, match="not up to date"):
            deletion.apply_deletion(plan)
        deletion.upgrade.assert_not_called()

        initial.explicit_revision("pending")
        with pytest.raises(ValueError, match="migration heads"):
            deletion.deletion_plan()
        with pytest.raises(ValueError, match="migration heads"):
            deletion.apply_deletion(plan)
        deletion.upgrade.assert_not_called()
        assert conn.scalar(sa.text("select id from users")) == 1
        assert conn.scalar(sa.text("select id from contacts")) == 2


class TestPostgresDeletion:
    def test_same_plan_in_different_schema_is_rejected(self, new_test_runner):
        original = sa.MetaData()
        sa.Table("contacts", original, sa.Column("id", sa.Integer, primary_key=True))
        public = new_test_runner(original)
        public.run()
        dev = {"db_schema": "ent_dev_delete_test"}
        branch = new_test_runner(original, prev_runner=public, args_override=dev)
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
