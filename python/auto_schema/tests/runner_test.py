from auto_schema.diff import Diff
from auto_schema.change_type import ChangeType
import pytest
import os
import shutil

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql
import alembic.operations.ops as alembicops
from alembic.autogenerate.api import AutogenContext
from alembic.migration import MigrationContext
from alembic.operations import Operations

from . import conftest
from . import testingutils
from auto_schema import runner
from auto_schema import ops
from auto_schema import schema_item
from auto_schema import compare

from typing import Any, Callable


def _get_revision_file(r, rev="head"):
    revisions = r.cmd.get_revisions(rev)
    assert revisions is not None
    assert len(revisions) == 1
    return testingutils.find_file_by_revision(r, revisions[0])


def _partial_index_metadata(predicate, *, columns=("owner_id",), full_text=False, **kwargs):
    metadata = sa.MetaData()
    table = sa.Table(
        "contacts", metadata,
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("owner_id", sa.Integer(), nullable=False),
        sa.Column("deleted_at", sa.TIMESTAMP()),
        sa.Column("status", sa.Text()),
        sa.Column("score", sa.Integer()),
    )
    if full_text:
        table.append_column(sa.Column("label", sa.Text()))
        table.append_constraint(schema_item.FullTextIndex("contacts_active_idx", info={
            "columns": ["label"],
            "postgresql_using": "gin",
            "postgresql_using_internals": "to_tsvector('english', label)",
            "postgresql_where": predicate,
        }))
    else:
        if predicate is not None:
            kwargs.update(postgresql_where=sa.text(predicate), sqlite_where=sa.text(predicate))
        sa.Index("contacts_active_idx", *(table.c[col] for col in columns), **kwargs)
    return metadata


def _enum_partial_index_metadata(values, predicate, full_text=False, *, schema=None, name="contact_status"):
    metadata = _partial_index_metadata(predicate, full_text=full_text)
    metadata.tables["contacts"].c.status.type = postgresql.ENUM(
        *values, name=name, schema=schema, create_type=False,
    )
    return metadata


def _reflected_partial_index(r):
    r.get_connection().commit()
    return next(
        index for index in sa.inspect(r.engine).get_indexes("contacts")
        if index["name"] == "contacts_active_idx"
    )


def _reflected_predicate(r):
    index = _reflected_partial_index(r)
    predicate = index.get("dialect_options", {}).get(
        f"{r.get_connection().dialect.name}_where"
    )
    return str(predicate) if predicate is not None else None


def _assert_no_predicate_views(r):
    if r.get_connection().dialect.name == "postgresql":
        assert r.get_connection().execute(sa.text(
            "SELECT count(*) FROM pg_class WHERE relnamespace = pg_my_temp_schema() "
            "AND relname LIKE 'ent_index_predicate_%'"
        )).scalar_one() == 0


def _assert_partial_index_change(new_test_runner, before, after):
    r = new_test_runner(before)
    r.run()
    original_predicate = _reflected_predicate(r)
    assert r.compute_changes() == []
    _assert_no_predicate_views(r)

    r2 = new_test_runner(after, r)
    changes = r2.compute_changes()
    assert len(changes) == 1
    assert isinstance(changes[0], alembicops.ModifyTableOps)
    assert [type(op) for op in changes[0].ops] == [
        alembicops.DropIndexOp, alembicops.CreateIndexOp,
    ]
    r2.run()
    updated_predicate = _reflected_predicate(r2)
    assert original_predicate != updated_predicate
    expected = next(iter(after.tables["contacts"].indexes))
    assert bool(_reflected_partial_index(r2)["unique"]) == bool(expected.unique)
    for _ in range(2):
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)
        r2.run()
        testingutils.assert_num_files(r2, 2)

    # Execute the generated downgrade and replay the upgrade, including predicates
    # reflected from PostgreSQL rather than copied from schema metadata.
    r2.downgrade("-1", delete_files=False)
    assert _reflected_predicate(r2) == original_predicate
    restored = new_test_runner(before, r2)
    assert restored.compute_changes() == []
    r2 = new_test_runner(after, restored)
    r2.upgrade()
    assert _reflected_predicate(r2) == updated_predicate
    assert r2.compute_changes() == []
    return r2


def test_normalize_generated_file_text_trims_trailing_whitespace():
    contents = (
        "CREATE TABLE accounts (" + "  \n"
        "    id INTEGER" + "\t \n"
        ");" + " \n\n"
        "   \n"
    )

    assert (
        runner._normalize_generated_file_text(contents)
        == "CREATE TABLE accounts (\n    id INTEGER\n);\n"
    )


def _db_extension_metadata(
    *,
    name: str,
    provisioned_by: str = "ent",
    version: str | None = None,
    install_schema: str | None = None,
    runtime_schemas: list[str] | None = None,
    drop_cascade: bool = False,
):
    metadata = sa.MetaData()
    metadata.info["db_extensions"] = {
        "public": [
            {
                "name": name,
                "provisioned_by": provisioned_by,
                "version": version,
                "install_schema": install_schema,
                "runtime_schemas": runtime_schemas or [],
                "drop_cascade": drop_cascade,
            }
        ]
    }
    return metadata


class BaseTestRunner(object):

    @pytest.mark.parametrize("before,after", [
        (None, "deleted_at IS NULL"),
        ("deleted_at IS NULL", None),
        ("deleted_at IS NULL", "deleted_at IS NOT NULL"),
        ("deleted_at IS NULL", "deleted_at IS NULL AND status = 'active'"),
        ("status = 'O''Brien  active'", "status = 'O''Brien active'"),
        ("CAST(score AS TEXT) > '2'", "score > 2"),
        ("status = '100%'", "status = '100%%'"),
        ("status LIKE 'active%'", "status LIKE 'archived%'"),
        (
            "deleted_at IS NULL AND (status = 'active' OR score > 2)",
            "(deleted_at IS NULL AND status = 'active') OR score > 2",
        ),
    ], ids=["added", "removed", "changed", "compound", "literal", "cast", "percent", "like", "precedence"])
    def test_same_name_index_predicate_change(self, new_test_runner, before, after):
        _assert_partial_index_change(
            new_test_runner,
            _partial_index_metadata(before, unique=True),
            _partial_index_metadata(after, unique=True),
        )

    def test_index_predicate_and_columns_change(self, new_test_runner):
        _assert_partial_index_change(
            new_test_runner,
            _partial_index_metadata("deleted_at IS NULL"),
            _partial_index_metadata(
                "deleted_at IS NOT NULL", columns=("owner_id", "status"), unique=True,
            ),
        )

    @pytest.mark.parametrize("predicate", [
        "deleted_at IS NULL",
        "deleted_at IS NULL AND (status = 'active' OR score > 2)",
        "status IN ('O''Brien  active', '100%')",
        "CAST(score AS TEXT) > '2'",
    ])
    def test_partial_index_repeated_autogen_no_change(self, new_test_runner, predicate):
        r = new_test_runner(_partial_index_metadata(predicate))
        r.run()
        for _ in range(2):
            assert r.compute_changes() == []
            _assert_no_predicate_views(r)
            r.run()
            testingutils.assert_num_files(r, 1)

    @pytest.mark.usefixtures("empty_metadata")
    def test_compute_changes_with_empty_metadata(self, new_test_runner, empty_metadata):
        r = new_test_runner(empty_metadata)
        assert r.compute_changes() == []
        testingutils.assert_no_changes_made(r)

    @pytest.mark.usefixtures("metadata_with_table")
    def test_compute_changes_with_new_table(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        assert len(r.compute_changes()) == 1
        testingutils.assert_no_changes_made(r)

    @pytest.mark.usefixtures("metadata_with_table")
    def test_index_added_and_removed(self, new_test_runner, metadata_with_table):
        testingutils.make_changes_and_restore(
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_table_with_index,
            "add index accounts_first_name_idx to accounts",
            "drop index accounts_first_name_idx from accounts",
            validate_schema=False
        )

    @pytest.mark.usefixtures("metadata_with_table")
    def test_index_added_and_removed_concurrently(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_table, conftest.metadata_with_table_with_index_concurrently)
        message = r2.revision_message()
        assert message == "add index accounts_first_name_idx to accounts"
        r2.run()

        add_contents = ""
        with open(_get_revision_file(r2), "r") as f:
            add_contents = f.read()
        assert "autocommit_block" in add_contents
        assert "create_index" in add_contents
        assert "postgresql_concurrently=True" in add_contents

        r3 = testingutils.recreate_metadata_fixture(
            new_test_runner, conftest.metadata_with_base_table_restored(), r2)
        message = r3.revision_message()
        assert message == "drop index accounts_first_name_idx from accounts"
        r3.run()

        drop_contents = ""
        with open(_get_revision_file(r3), "r") as f:
            drop_contents = f.read()
        assert "drop_index" in drop_contents
        assert "accounts_first_name_idx" in drop_contents

    @pytest.mark.usefixtures("metadata_with_table")
    def test_index_added_and_removed_where(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_table, conftest.metadata_with_table_with_index_where)
        message = r2.revision_message()
        assert message == "add index accounts_first_name_idx to accounts"
        r2.run()

        add_contents = ""
        with open(_get_revision_file(r2), "r") as f:
            add_contents = f.read()
        assert "create_index" in add_contents
        assert (
            "postgresql_where=sa.text('first_name IS NOT NULL')" in add_contents
            or "sqlite_where=sa.text('first_name IS NOT NULL')" in add_contents
        )

        r3 = testingutils.recreate_metadata_fixture(
            new_test_runner, conftest.metadata_with_base_table_restored(), r2)
        message = r3.revision_message()
        assert message == "drop index accounts_first_name_idx from accounts"
        r3.run()

        drop_contents = ""
        with open(_get_revision_file(r3), "r") as f:
            drop_contents = f.read()
        assert "drop_index" in drop_contents
        assert "accounts_first_name_idx" in drop_contents

    @pytest.mark.usefixtures("metadata_with_two_tables")
    def test_compute_changes_with_two_tables(self, new_test_runner, metadata_with_two_tables):
        r = new_test_runner(metadata_with_two_tables)
        assert len(r.compute_changes()) == 2
        testingutils.assert_no_changes_made(r)

    @pytest.mark.usefixtures("metadata_with_foreign_key")
    def test_compute_changes_with_foreign_key_table(self, new_test_runner, metadata_with_foreign_key):
        r = new_test_runner(metadata_with_foreign_key)
        assert len(r.compute_changes()) == 2
        testingutils.assert_no_changes_made(r)

    @pytest.mark.usefixtures("metadata_with_foreign_key_to_same_table")
    def test_compute_changes_with_foreign_key_to_same_table(self, new_test_runner, metadata_with_foreign_key_to_same_table):
        r = new_test_runner(metadata_with_foreign_key_to_same_table)
        # same table so don't need a second change. this is where the extra checks we're seeing are coming from?
        assert len(r.compute_changes()) == 1
        testingutils.assert_no_changes_made(r)

    @pytest.mark.usefixtures("metadata_with_table")
    def test_revision_message(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)

        message = r.revision_message()
        assert message == "add accounts table"

    @pytest.mark.usefixtures("metadata_with_two_tables")
    def test_revision_message_two_tables(self, new_test_runner, metadata_with_two_tables):
        r = new_test_runner(metadata_with_two_tables)

        message = r.revision_message()
        assert message == "add accounts table\nadd messages table"

    @pytest.mark.usefixtures("metadata_with_table")
    def test_new_revision(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)

        r.revision()

        # 1 schema file should have been created
        testingutils.assert_num_files(r, 1)
        testingutils.assert_num_tables(r, 0)

    @pytest.mark.usefixtures("metadata_with_table")
    def test_new_revision_with_multi_step(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)

        r.revision()

        # 1 schema file should have been created
        testingutils.assert_num_files(r, 1)

        # upgrade the schema in between. let's do a cursory check that it works
        r.upgrade()

        # confirm that 2 tables were created
        testingutils.assert_num_tables(r, 2, ['accounts', 'alembic_version'])

        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_table, conftest.messages_table)

        r2.revision()

        # we should have a 2nd schema path
        testingutils.assert_num_files(r2, 2)

        # upgrade the schema and let's confirm it works
        r2.upgrade()

        # confirm that a 3rd table was created
        testingutils.assert_num_tables(
            r2, 3, ['accounts', 'alembic_version', 'messages'])

    @pytest.mark.usefixtures("metadata_with_table")
    def test_new_table_add(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

    @pytest.mark.usefixtures("metadata_with_table")
    def test_multi_column_index_added_and_removed(self, new_test_runner, metadata_with_table):
        def post_r2_func(r2):
            tables = [t for t in r2.get_metadata(
            ).sorted_tables if t.name == "accounts"]
            assert len(tables) == 1
            table = tables[0]

            assert len(table.indexes) == 1
            index = table.indexes.copy().pop()
            assert len(index.columns) == 2

        testingutils.make_changes_and_restore(
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_multi_column_index,
            "add index accounts_first_name_last_name_idx to accounts",
            "drop index accounts_first_name_last_name_idx from accounts",
            validate_schema=False,
            post_r2_func=post_r2_func
        )

    @pytest.mark.usefixtures("metadata_with_multi_column_pkey_constraint")
    def test_new_table_with_multi_column_pkey_constraint(self, new_test_runner, metadata_with_multi_column_pkey_constraint):
        r = new_test_runner(metadata_with_multi_column_pkey_constraint)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_with_multi_column_pkey_constraint,
            new_table_names=['user_friends_edge'],
        )

        tables = r.get_metadata().sorted_tables
        assert len(r.get_metadata().sorted_tables) == 1
        table = tables.pop()

        assert len(table.constraints) == 1
        constraint = table.constraints.pop()
        assert isinstance(constraint, sa.PrimaryKeyConstraint)
        assert len(constraint.columns) == 3

    @pytest.mark.usefixtures("metadata_with_multi_column_unique_constraint")
    def test_new_table_with_multi_column_unique_constraint(self, new_test_runner, metadata_with_multi_column_unique_constraint):
        r = new_test_runner(metadata_with_multi_column_unique_constraint)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_with_multi_column_unique_constraint,
            new_table_names=['contacts'],
        )

        tables = r.get_metadata().sorted_tables
        assert len(r.get_metadata().sorted_tables) == 1
        table = tables.pop()

        assert len(table.constraints) == 2
        constraints = table._sorted_constraints
        # first constraint, we don't care about but acknowledge
        assert isinstance(constraints[0], sa.PrimaryKeyConstraint)
        constraint = constraints[1]
        assert isinstance(constraint, sa.UniqueConstraint)
        assert len(constraint.columns) == 2

        dialect = r.get_connection().dialect.name
        # can't drop a constraint in sqlite so skipping below
        if dialect == 'sqlite':
            return

        r2 = testingutils.recreate_metadata_fixture(
            new_test_runner, conftest.metadata_with_contacts_table_with_no_unique_constraint(), r)
        message = r2.revision_message()
        assert message == "drop constraint contacts_unique_email_per_contact from contacts"

        r2.run()

        testingutils.assert_num_files(r2, 2)
        testingutils.assert_num_tables(r2, 2, ['alembic_version', 'contacts'])

    @pytest.mark.usefixtures("metadata_with_multi_column_fkey_constraint")
    def test_new_table_with_multi_column_fkey_constraint(self, new_test_runner, metadata_with_multi_column_fkey_constraint):
        r = new_test_runner(metadata_with_multi_column_fkey_constraint)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_with_multi_column_fkey_constraint,
            new_table_names=['t1', 't2'],
        )

        tables = r.get_metadata().sorted_tables
        assert len(r.get_metadata().sorted_tables) == 2
        tables = [t for t in tables if t.name == 't2']
        table = tables[0]

        assert len(table.constraints) == 2
        constraints = table._sorted_constraints
        # first constraint, we don't care about but acknowledge
        assert isinstance(constraints[0], sa.PrimaryKeyConstraint)
        constraint = constraints[1]
        assert isinstance(constraint, sa.ForeignKeyConstraint)
        assert len(constraint.columns) == 2

        dialect = r.get_connection().dialect.name
        # can't drop a constraint in sqlite so skipping below
        if dialect == 'sqlite':
            return

        r2 = testingutils.recreate_metadata_fixture(
            new_test_runner, conftest.metadata_with_multi_column_fkey_constraint_removed(), r)
        message = r2.revision_message()
        assert message == "drop constraint t2_fkey from t2"

        r2.run()

        testingutils.assert_num_files(r2, 2)
        testingutils.assert_num_tables(r2, 3, ['alembic_version', 't1', 't2'])

    # ideally we catch the expected error but this is the best we seem to be able to do do for now

    @pytest.mark.usefixtures("metadata_with_multi_column_fkey_constraint_no_constraint_reference_table")
    @pytest.mark.xfail()
    def test_new_table_with_invalid_multi_column_constraint(self, new_test_runner, metadata_with_multi_column_fkey_constraint_no_constraint_reference_table):
        r = new_test_runner(
            metadata_with_multi_column_fkey_constraint_no_constraint_reference_table)

        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_with_multi_column_fkey_constraint_no_constraint_reference_table,
            new_table_names=['t1', 't2'],
        )

    @pytest.mark.usefixtures("metadata_with_column_check_constraint")
    def test_new_table_with_column_check_constraint(self, new_test_runner, metadata_with_column_check_constraint):
        r = new_test_runner(metadata_with_column_check_constraint)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_with_column_check_constraint,
            new_table_names=['t1'],
        )

        tables = r.get_metadata().sorted_tables
        assert len(r.get_metadata().sorted_tables) == 1
        table = tables.pop()

        assert len(table.constraints) == 2
        constraints = table._sorted_constraints
        # first constraint, we don't care about but acknowledge
        assert isinstance(constraints[0], sa.PrimaryKeyConstraint)
        constraint = constraints[1]
        assert isinstance(constraint, sa.CheckConstraint)
        assert len(constraint.columns) == 0

    @pytest.mark.usefixtures("metadata_with_multi_column_check_constraint")
    def test_new_table_with_multi_column_check_constraint(self, new_test_runner, metadata_with_multi_column_check_constraint):
        r = new_test_runner(metadata_with_multi_column_check_constraint)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_with_multi_column_check_constraint,
            new_table_names=['t1'],
        )

        tables = r.get_metadata().sorted_tables
        assert len(r.get_metadata().sorted_tables) == 1
        table = tables.pop()

        assert len(table.constraints) == 4
        constraints = table._sorted_constraints
        # first constraint, we don't care about but acknowledge
        assert isinstance(constraints[0], sa.PrimaryKeyConstraint)
        for idx in range(1, 4):
            constraint = constraints[idx]
            assert isinstance(constraint, sa.CheckConstraint)
            assert len(constraint.columns) == 0

    @pytest.mark.usefixtures("metadata_with_table")
    def test_sequential_table_adds(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        # recreate runner with last runner
        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_table, conftest.messages_table)
        r2.run()

        # should have the expected files with the expected tables
        testingutils.assert_num_files(r2, 2)
        testingutils.assert_num_tables(
            r2, 3, ['accounts', 'alembic_version', 'messages'])

        testingutils.validate_metadata_after_change(r2, metadata_with_table)

    @pytest.mark.usefixtures("metadata_with_two_tables")
    def test_multiple_tables_added(self, new_test_runner, metadata_with_two_tables):
        r = new_test_runner(metadata_with_two_tables)
        r.run()

        # should have the expected file with the expected tables
        # because 2 new tables added at the same time, only one schema file needed
        testingutils.assert_num_files(r, 1)
        testingutils.assert_num_tables(
            r, 3, ['accounts', 'alembic_version', 'messages'])

        testingutils.validate_metadata_after_change(
            r, metadata_with_two_tables)

    @pytest.mark.usefixtures("metadata_with_no_edges", "metadata_with_assoc_edge_config")
    def test_no_new_edges(self, new_test_runner, metadata_with_no_edges, metadata_with_assoc_edge_config):
        testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_no_edges,
            '',
            metadata_with_assoc_edge_config,
            num_files=1,  # just the first file
            num_changes=0
        )

    @pytest.mark.usefixtures("metadata_with_one_edge", "empty_metadata")
    def test_remove_last_edge_before_dropping_assoc_edge_config(
        self, new_test_runner, metadata_with_one_edge, empty_metadata
    ):
        r = new_test_runner(metadata_with_one_edge)
        r.run()
        edge_sql = sa.text("SELECT edge_name, edge_table, symmetric_edge FROM assoc_edge_config")
        original_edges = r.get_connection().execute(edge_sql).all()
        r.get_connection().commit()
        r2 = new_test_runner(empty_metadata, r)
        diff = r2.compute_changes()
        remove_idx = next(idx for idx, op in enumerate(diff) if isinstance(op, ops.RemoveEdgesOp))
        drop_idx = next(
            idx for idx, op in enumerate(diff)
            if isinstance(op, alembicops.DropTableOp) and op.table_name == "assoc_edge_config"
        )
        assert remove_idx < drop_idx
        r2.get_connection().commit()
        r2.revision(diff)
        r2.upgrade()
        assert not sa.inspect(r2.engine).has_table("assoc_edge_config")
        assert r2.compute_changes() == []
        r2.get_connection().commit()
        r2.downgrade("-1", delete_files=False)
        assert r2.get_connection().execute(edge_sql).all() == original_edges
        r2.get_connection().commit()
        restored = new_test_runner(metadata_with_one_edge, r2)
        assert restored.compute_changes() == []
        r2 = new_test_runner(empty_metadata, restored)
        r2.upgrade()
        assert not sa.inspect(r2.engine).has_table("assoc_edge_config")
        assert r2.compute_changes() == []

    @pytest.mark.usefixtures("metadata_with_one_edge", "metadata_with_assoc_edge_config")
    def test_one_new_edge(self, new_test_runner, metadata_with_one_edge, metadata_with_assoc_edge_config):
        testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_one_edge,
            "add edge UserToFollowersEdge",
            metadata_with_assoc_edge_config
        )

    @pytest.mark.usefixtures("metadata_with_symmetric_edge", "metadata_with_assoc_edge_config")
    def test_symmetric_edge(self, new_test_runner, metadata_with_symmetric_edge, metadata_with_assoc_edge_config):
        testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_symmetric_edge,
            "add edge UserToFriendsEdge",
            metadata_with_assoc_edge_config
        )

    @pytest.mark.usefixtures("metadata_with_one_edge", "metadata_with_no_edges", "metadata_with_assoc_edge_config")
    def test_new_edge_then_remove(self, new_test_runner, metadata_with_one_edge, metadata_with_no_edges, metadata_with_assoc_edge_config):
        r = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_one_edge,
            "add edge UserToFollowersEdge",
            metadata_with_assoc_edge_config
        )

        testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_no_edges,
            "remove edge UserToFollowersEdge",
            metadata_with_assoc_edge_config,
            num_files=3,
            prev_runner=r
        )

    @pytest.mark.usefixtures("metadata_with_inverse_edge", "metadata_with_assoc_edge_config")
    def test_inverse_edge_added_same_time(self, new_test_runner, metadata_with_inverse_edge, metadata_with_no_edges, metadata_with_assoc_edge_config):
        r = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_inverse_edge,
            "add edges UserToFolloweesEdge, UserToFollowersEdge",
            metadata_with_assoc_edge_config
        )

        testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_no_edges,
            "remove edges UserToFolloweesEdge, UserToFollowersEdge",
            metadata_with_assoc_edge_config,
            prev_runner=r,
            num_files=3,
        )

    @pytest.mark.usefixtures("metadata_with_one_edge", "metadata_with_inverse_edge", "metadata_with_no_edges", "metadata_with_assoc_edge_config")
    def test_inverse_edge_added_after(self, new_test_runner, metadata_with_one_edge, metadata_with_inverse_edge, metadata_with_no_edges, metadata_with_assoc_edge_config):
        r = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_one_edge,
            "add edge UserToFollowersEdge",
            metadata_with_assoc_edge_config
        )
        # downgrade and upgrade once to confirm the downgrade path works
        r.downgrade('-1', delete_files=False)
        r.upgrade()

        # TODO need to change the rendered to only show the minimum
        # e.g. op.remove_edge(edge_type)

        r2 = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_inverse_edge,
            "add edge UserToFolloweesEdge\nmodify edge UserToFollowersEdge",
            metadata_with_assoc_edge_config,
            prev_runner=r,
            num_files=3,
            num_changes=2,
        )
        r2.downgrade('-1', delete_files=False)
        r2.upgrade()

        r3 = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_no_edges,
            "remove edges UserToFolloweesEdge, UserToFollowersEdge",
            metadata_with_assoc_edge_config,
            prev_runner=r2,
            num_files=4,
            num_changes=1,
        )
        r3.downgrade('-1', delete_files=False)
        r3.upgrade()

    @pytest.mark.usefixtures("metadata_with_one_edge", "metadata_with_assoc_edge_config")
    def test_edge_in_db_modified(self, new_test_runner, metadata_with_one_edge, metadata_with_assoc_edge_config):
        r = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_one_edge,
            "add edge UserToFollowersEdge",
            metadata_with_assoc_edge_config
        )
        conn = r.get_connection()
        conn.execute(
            sa.text(
                "UPDATE assoc_edge_config SET edge_table = 'user_to_followers_edge_incorrect'")
        )

        # validate edges fails because edges incorrect
        with pytest.raises(AssertionError):
            testingutils.validate_edges_from_metadata(
                metadata_with_one_edge, r)

        # edge is modified
        r2 = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_one_edge,
            "modify edge UserToFollowersEdge",
            metadata_with_assoc_edge_config,
            num_files=3,
            prev_runner=r,
            num_changes=1
        )

        # run again, nothing
        testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_one_edge,
            "",
            metadata_with_assoc_edge_config,
            num_files=3,
            prev_runner=r2,
            num_changes=0
        )

    @pytest.mark.usefixtures("metadata_with_inverse_edge", "metadata_with_assoc_edge_config")
    def test_multiple_edge_table_incorrect_and_modified(self, new_test_runner, metadata_with_inverse_edge, metadata_with_assoc_edge_config):
        r = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_inverse_edge,
            "add edges UserToFolloweesEdge, UserToFollowersEdge",
            metadata_with_assoc_edge_config
        )
        conn = r.get_connection()
        conn.execute(
            sa.text("UPDATE assoc_edge_config SET edge_table = 'user_to_followers_edge_incorrect'"))

        # validate edges fails because edges incorrect
        with pytest.raises(AssertionError):
            testingutils.validate_edges_from_metadata(
                metadata_with_inverse_edge, r)

        # edge is modified
        r2 = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_inverse_edge,
            "modify edge UserToFollowersEdge\nmodify edge UserToFolloweesEdge",
            metadata_with_assoc_edge_config,
            num_files=3,
            prev_runner=r,
            num_changes=2
        )

        # run again, nothing
        testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_inverse_edge,
            "",
            metadata_with_assoc_edge_config,
            num_files=3,
            prev_runner=r2,
            num_changes=0
        )

    @pytest.mark.usefixtures("metadata_with_nullable_fields")
    def test_new_table_with_nullable_fields(self, new_test_runner, metadata_with_nullable_fields):
        r = new_test_runner(metadata_with_nullable_fields)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_nullable_fields)

    @pytest.mark.usefixtures("metadata_with_foreign_key_to_same_table")
    def test_with_foreign_key_to_same_table(self, new_test_runner, metadata_with_foreign_key_to_same_table):
        r = new_test_runner(metadata_with_foreign_key_to_same_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_foreign_key_to_same_table, new_table_names=["assoc_edge_config"])

    @pytest.mark.usefixtures('metadata_with_request_data')
    def test_saving_data(self, new_test_runner, metadata_with_request_data):
        r = new_test_runner(metadata_with_request_data)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_request_data, new_table_names=["request_statuses"])

        testingutils.validate_data_from_metadata(metadata_with_request_data, r)

        new_metadata = conftest.metadata_with_row_removed(
            metadata_with_request_data)
        r2 = testingutils.new_runner_from_old(
            r, new_test_runner, new_metadata)

        diff = r2.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], ops.RemoveRowsOp)

        assert r2.revision_message() == "remove row from request_statuses"

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, new_metadata)
        testingutils.validate_data_from_metadata(new_metadata, r2)

        new_metadata = conftest.metadata_with_rows_added(
            metadata_with_request_data)
        r3 = testingutils.new_runner_from_old(
            r, new_test_runner, new_metadata)

        diff = r3.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], ops.AddRowsOp)
        assert r3.revision_message() == "add rows to request_statuses"

        r3.run()
        testingutils.assert_num_files(r3, 3)
        testingutils.validate_metadata_after_change(r3, new_metadata)
        testingutils.validate_data_from_metadata(new_metadata, r3)

    @pytest.mark.usefixtures('metadata_with_multiple_data_tables')
    def test_saving_complex_data(self, new_test_runner, metadata_with_multiple_data_tables):
        r = new_test_runner(metadata_with_multiple_data_tables)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_with_multiple_data_tables,
            # got 3 tables
            new_table_names=["request_statuses", "rainbows"]
        )

        # data is as expected
        testingutils.validate_data_from_metadata(
            metadata_with_multiple_data_tables, r)

        # update multiple objects so there's different values
        new_metadata = conftest.metadata_with_rainbows_enum_changed(
            metadata_with_multiple_data_tables)
        r2 = testingutils.new_runner_from_old(
            r, new_test_runner, new_metadata)

        diff = r2.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], ops.ModifyRowsOp)
        assert r2.revision_message() == 'modify rows in rainbows'

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, new_metadata)
        testingutils.validate_data_from_metadata(new_metadata, r2)

    @pytest.mark.usefixtures('metadata_with_triple_pkey')
    def test_multiple_column_pkey(self, new_test_runner, metadata_with_triple_pkey):
        r = new_test_runner(metadata_with_triple_pkey)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_with_triple_pkey,
            # got 3 tables
            new_table_names=["group_members", "roles"]
        )
        testingutils.validate_data_from_metadata(metadata_with_triple_pkey, r)

        # remove rows
        new_metadata = conftest.metadata_with_triple_pkey_with_rows_removed(
            metadata_with_triple_pkey)
        r2 = testingutils.new_runner_from_old(
            r, new_test_runner, new_metadata)

        diff = r2.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], ops.RemoveRowsOp)
        assert r2.revision_message() == 'remove rows from group_members'

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, new_metadata)
        testingutils.validate_data_from_metadata(new_metadata, r2)

        # modify row
        new_metadata = conftest.metadata_with_triple_pkey_with_rows_changed(
            metadata_with_triple_pkey)
        r3 = testingutils.new_runner_from_old(
            r, new_test_runner, new_metadata)

        diff = r3.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], ops.ModifyRowsOp)
        assert r3.revision_message() == 'modify rows in group_members'

        r3.run()
        testingutils.assert_num_files(r3, 3)
        testingutils.validate_metadata_after_change(r3, new_metadata)
        testingutils.validate_data_from_metadata(new_metadata, r3)

    @pytest.mark.usefixtures("table_with_timestamptz_plus_date")
    def test_table_with_timestamptz_plus_date(self, new_test_runner, table_with_timestamptz_plus_date):
        r = new_test_runner(table_with_timestamptz_plus_date)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            table_with_timestamptz_plus_date,
        )
        testingutils.validate_data_from_metadata(
            table_with_timestamptz_plus_date, r)

    @pytest.mark.usefixtures("metadata_table_with_time")
    def test_table_with_time(self, new_test_runner, metadata_table_with_time):
        r = new_test_runner(metadata_table_with_time)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_table_with_time,
            new_table_names=["hours"]
        )
        testingutils.validate_data_from_metadata(metadata_table_with_time, r)

    @pytest.mark.usefixtures("metadata_table_with_timetz")
    def test_table_with_timetz(self, new_test_runner, metadata_table_with_timetz):
        r = new_test_runner(metadata_table_with_timetz)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r,
            metadata_table_with_timetz,
            new_table_names=["hours"]
        )
        testingutils.validate_data_from_metadata(metadata_table_with_timetz, r)

    @pytest.mark.usefixtures("metadata_with_one_edge", "metadata_with_assoc_edge_config")
    def test_fix_edges(self, new_test_runner, metadata_with_one_edge, metadata_with_assoc_edge_config):
        r = testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_one_edge,
            "add edge UserToFollowersEdge",
            metadata_with_assoc_edge_config
        )

        # no changes when re-run
        testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_one_edge,
            "",
            metadata_with_assoc_edge_config,
            num_files=2,
            prev_runner=r,
            num_changes=0
        )

        # can re-run with same edges and nothing happens
        runner.Runner.fix_edges(metadata_with_one_edge, {
                                'connection': r.connection})

        conn = r.get_connection()
        conn.execute(sa.text('delete from assoc_edge_config'))

        # commit in between. not 100% sure why we need it but we also do it in conftest.py
        conn.commit()

        # validate edges fails because edges incorrect
        with pytest.raises(AssertionError):
            testingutils.validate_edges_from_metadata(
                metadata_with_one_edge, r)

        # re-run again. it fixes
        runner.Runner.fix_edges(metadata_with_one_edge, {'connection': conn})

        # no changes
        testingutils.run_edge_metadata_script(
            new_test_runner,
            metadata_with_one_edge,
            "",
            metadata_with_assoc_edge_config,
            num_files=2,
            prev_runner=r,
            num_changes=0
        )

    @pytest.mark.usefixtures("metadata_with_bigint")
    def test_tables_with_biginit(self, new_test_runner, metadata_with_bigint):
        r = new_test_runner(metadata_with_bigint)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_bigint, new_table_names=['tbl'])

    @pytest.mark.usefixtures("metadata_with_table")
    def test_drop_table_with_index(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_table, conftest.metadata_with_table_with_index)

        message = r2.revision_message()
        assert message == "add index accounts_first_name_idx to accounts"

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.assert_num_tables(r2, 2)

        # no tables
        new_metadata = sa.MetaData()
        r2 = testingutils.new_runner_from_old(
            r,
            new_test_runner,
            new_metadata
        )

        diff = r2.compute_changes()

        assert len(diff) == 2

        modify_table = [op for op in diff if isinstance(
            op, alembicops.ModifyTableOps)]
        drop_table = [op for op in diff if isinstance(
            op, alembicops.DropTableOp)]
        assert len(modify_table) == 1
        assert len(drop_table) == 1

        d = Diff(diff, group_by_table=False)
        assert d.list_changes() == [{
            'change': ChangeType.DROP_INDEX,
            "index": "accounts_first_name_idx",
            'desc': 'drop index accounts_first_name_idx from accounts',
        }, {
            'change': ChangeType.DROP_TABLE,
            'desc': 'drop accounts table',
        }]

        d2 = Diff(diff, group_by_table=True)
        assert d2.changes() == {
            'accounts': [{
                'change': ChangeType.DROP_INDEX,
                "index": "accounts_first_name_idx",
                'desc': 'drop index accounts_first_name_idx from accounts',
            }, {
                'change': ChangeType.DROP_TABLE,
                'desc': 'drop accounts table',
            }]
        }

        r2.run()
        testingutils.assert_num_files(r2, 3)
        testingutils.validate_metadata_after_change(r2, new_metadata)


class TestPostgresRunner(BaseTestRunner):

    @pytest.mark.parametrize("full_text", [False, True])
    @pytest.mark.parametrize("extension_name,predicate", [
        ("pg_trgm", "similarity(status, 'active') > 0.5"),
        ("citext", "status::citext = 'active'"),
    ])
    def test_partial_index_predicate_with_pending_extension(self, new_test_runner, full_text, extension_name, predicate):
        before = _partial_index_metadata("status = 'active'", full_text=full_text)
        r = new_test_runner(before)
        r.run()
        original_predicate = _reflected_predicate(r)
        after = _partial_index_metadata(predicate, full_text=full_text)
        after.info.update(_db_extension_metadata(name=extension_name).info)
        r2 = new_test_runner(after, r)
        changes = r2.compute_changes()
        assert [type(op) for op in changes] == [
            ops.CreateExtensionOp, alembicops.ModifyTableOps,
        ]
        assert [type(op) for op in changes[1].ops] == (
            [ops.DropFullTextIndexOp, ops.CreateFullTextIndexOp] if full_text else
            [alembicops.DropIndexOp, alembicops.CreateIndexOp]
        )
        r2.revision()
        # Autogeneration must leave extension installation to the migration.
        assert r2.get_connection().execute(sa.text(
            "SELECT count(*) FROM pg_extension WHERE extname = :name"
        ), {"name": extension_name}).scalar_one() == 0
        assert _reflected_predicate(r2) == original_predicate
        _assert_no_predicate_views(r2)
        r2.upgrade()
        updated_predicate = _reflected_predicate(r2)
        assert updated_predicate != original_predicate
        for _ in range(2):
            assert r2.compute_changes() == []
            _assert_no_predicate_views(r2)
            r2.run()
            testingutils.assert_num_files(r2, 2)

        r2.downgrade("-1", delete_files=False)
        assert _reflected_predicate(r2) == original_predicate
        assert r2.get_connection().execute(sa.text(
            "SELECT count(*) FROM pg_extension WHERE extname = :name"
        ), {"name": extension_name}).scalar_one() == 0
        r2.get_connection().commit()
        restored = new_test_runner(before, r2)
        assert restored.compute_changes() == []
        r2 = new_test_runner(after, restored)
        r2.upgrade()
        assert _reflected_predicate(r2) == updated_predicate
        assert r2.compute_changes() == []

    def test_partial_index_predicate_with_pending_extension_update(self, new_test_runner):
        before = _partial_index_metadata("status = 'active'")
        before.info.update(_db_extension_metadata(name="pg_trgm", version="1.3").info)
        r = new_test_runner(before)
        r.run()
        after = _partial_index_metadata("strict_word_similarity(status, 'active') > 0.5")
        after.info.update(_db_extension_metadata(name="pg_trgm", version="1.4").info)
        r2 = new_test_runner(after, r)
        assert [type(op) for op in r2.compute_changes()] == [
            ops.UpdateExtensionOp, alembicops.ModifyTableOps,
        ]
        r2.revision()
        assert r2.get_connection().execute(sa.text(
            "SELECT extversion FROM pg_extension WHERE extname = 'pg_trgm'"
        )).scalar_one() == "1.3"
        r2.get_connection().commit()
        r2.upgrade()
        assert "strict_word_similarity" in _reflected_predicate(r2)
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)
        # PostgreSQL provides an upgrade path but no reverse version script.
        replay = new_test_runner(after, new_database=True)
        shutil.copytree(
            os.path.join(r2.get_schema_path(), "versions"),
            os.path.join(replay.get_schema_path(), "versions"), dirs_exist_ok=True,
        )
        replay.upgrade()
        assert replay.compute_changes() == []

    @pytest.mark.parametrize("full_text", [False, True])
    def test_partial_index_predicate_with_pending_extension_schema_move(self, new_test_runner, full_text):
        before = _partial_index_metadata("similarity(status, 'active') > 0.1", full_text=full_text)
        before.info.update(_db_extension_metadata(name="pg_trgm", install_schema="public").info)
        r = new_test_runner(before)
        r.run()
        original_predicate = _reflected_predicate(r)
        r.get_connection().execute(sa.schema.CreateSchema("trigram_ext"))
        r.get_connection().commit()
        after = _partial_index_metadata(
            "trigram_ext.similarity(status, 'active') > 0.5", full_text=full_text,
        )
        after.info.update(_db_extension_metadata(name="pg_trgm", install_schema="trigram_ext").info)
        r2 = new_test_runner(after, r)
        assert [type(op) for op in r2.compute_changes()] == [
            ops.SetExtensionSchemaOp, alembicops.ModifyTableOps,
        ]
        r2.revision()
        assert r2.get_connection().execute(sa.text(
            "SELECT extnamespace::regnamespace::text FROM pg_extension WHERE extname = 'pg_trgm'"
        )).scalar_one() == "public"
        r2.get_connection().commit()
        r2.upgrade()
        updated_predicate = _reflected_predicate(r2)
        assert updated_predicate != original_predicate
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)
        r2.downgrade("-1", delete_files=False)
        assert _reflected_predicate(r2) == original_predicate
        assert r2.get_connection().execute(sa.text(
            "SELECT extnamespace::regnamespace::text FROM pg_extension WHERE extname = 'pg_trgm'"
        )).scalar_one() == "public"
        r2.get_connection().commit()
        restored = new_test_runner(before, r2)
        assert restored.compute_changes() == []
        r2 = new_test_runner(after, restored)
        r2.upgrade()
        assert _reflected_predicate(r2) == updated_predicate
        assert r2.compute_changes() == []

    def test_pending_extension_does_not_defer_syntax_errors(self, new_test_runner):
        r = new_test_runner(_partial_index_metadata("status = 'active'"))
        r.run()
        after = _partial_index_metadata("status =")
        after.info.update(_db_extension_metadata(name="pg_trgm").info)
        r2 = new_test_runner(after, r)
        with pytest.raises(sa.exc.ProgrammingError, match="syntax error"):
            r2.compute_changes()
        _assert_no_predicate_views(r2)

    def test_pending_extension_leaves_unchanged_predicate_alone(self, new_test_runner):
        r = new_test_runner(_partial_index_metadata("status = 'active'"))
        r.run()
        after = _partial_index_metadata("status = 'active'")
        after.info.update(_db_extension_metadata(name="pg_trgm").info)
        r2 = new_test_runner(after, r)
        assert [type(op) for op in r2.compute_changes()] == [ops.CreateExtensionOp]
        r2.run()
        assert r2.compute_changes() == []

    @pytest.mark.parametrize("installed", [False, True])
    def test_missing_function_without_pending_extension_still_fails(self, new_test_runner, installed):
        before = _partial_index_metadata("status = 'active'")
        if installed:
            before.info.update(_db_extension_metadata(name="pg_trgm").info)
        r = new_test_runner(before)
        r.run()
        after = _partial_index_metadata("missing_similarity(status, 'active') > 0.5")
        if installed:
            after.info.update(_db_extension_metadata(name="pg_trgm").info)
        r2 = new_test_runner(after, r)
        with pytest.raises(sa.exc.ProgrammingError, match="function missing_similarity.*does not exist"):
            r2.compute_changes()
        _assert_no_predicate_views(r2)

    @pytest.mark.parametrize("full_text", [False, True])
    @pytest.mark.parametrize("predicate,reflected", [
        ("NULL", "NULL::boolean"),
        ("'false'", "false"),
    ])
    def test_partial_index_predicate_uses_where_context(self, new_test_runner, full_text, predicate, reflected):
        r = new_test_runner(_partial_index_metadata(predicate, full_text=full_text))
        r.run()
        assert _reflected_predicate(r) == reflected
        for _ in range(2):
            assert r.compute_changes() == []
            _assert_no_predicate_views(r)
            r.run()
            testingutils.assert_num_files(r, 1)

    @pytest.mark.parametrize("full_text", [False, True])
    @pytest.mark.parametrize("predicate", ["TRUE", "((TRUE::boolean))", "'yes'"])
    def test_partial_index_where_true_matches_absent_predicate(self, new_test_runner, full_text, predicate):
        r = new_test_runner(_partial_index_metadata(predicate, full_text=full_text))
        r.run()
        assert _reflected_predicate(r) is None
        for _ in range(2):
            assert r.compute_changes() == []
            _assert_no_predicate_views(r)
            r.run()
            testingutils.assert_num_files(r, 1)
        r2 = new_test_runner(_partial_index_metadata(None, full_text=full_text), r)
        assert r2.compute_changes() == []

    @pytest.mark.parametrize("before,after", [
        ("TRUE", "NULL"),
        ("'false'", "TRUE"),
    ])
    def test_partial_index_constant_predicate_change(self, new_test_runner, before, after):
        _assert_partial_index_change(
            new_test_runner, _partial_index_metadata(before), _partial_index_metadata(after),
        )

    @pytest.mark.parametrize("full_text", [False, True])
    @pytest.mark.parametrize("predicate", [
        None,
        "score IS NOT NULL",
        "(score - DATE '2020-01-01') > 1",
    ], ids=["added", "either_type", "old_type_only"])
    def test_partial_index_predicate_with_pending_column_type(self, new_test_runner, full_text, predicate):
        before = _partial_index_metadata(predicate, full_text=full_text)
        before.tables["contacts"].c.score.type = sa.Date()
        r = new_test_runner(before)
        r.run()
        original_predicate = _reflected_predicate(r)
        r.get_connection().execute(sa.text(
            "INSERT INTO contacts (id, owner_id, score) VALUES (1, 1, DATE '2020-01-03')"
        ))
        r.get_connection().commit()

        after = _partial_index_metadata(
            "(score - DATE '2020-01-01') > INTERVAL '1 day'", full_text=full_text,
        )
        after.tables["contacts"].c.score.type = sa.TIMESTAMP()
        r2 = new_test_runner(after, r)
        changes = r2.compute_changes()
        assert len(changes) == 1
        assert [type(op) for op in changes[0].ops] == [
            ops.DropFullTextIndexOp if full_text else alembicops.DropIndexOp,
            alembicops.AlterColumnOp,
            ops.CreateFullTextIndexOp if full_text else alembicops.CreateIndexOp,
        ]
        r2.revision()
        # Comparison must use the pending operation without changing the live DB.
        columns = {column["name"]: column for column in sa.inspect(r2.engine).get_columns("contacts")}
        assert isinstance(columns["score"]["type"], sa.Date)
        assert _reflected_predicate(r2) == original_predicate
        _assert_no_predicate_views(r2)
        r2.upgrade()
        updated_predicate = _reflected_predicate(r2)
        assert updated_predicate != original_predicate
        columns = {column["name"]: column for column in sa.inspect(r2.engine).get_columns("contacts")}
        assert isinstance(columns["score"]["type"], sa.TIMESTAMP)
        assert r2.get_connection().execute(sa.text(
            "SELECT count(*) FROM contacts WHERE score = TIMESTAMP '2020-01-03 00:00:00'"
        )).scalar_one() == 1
        r2.get_connection().commit()
        for _ in range(2):
            assert r2.compute_changes() == []
            r2.run()
            testingutils.assert_num_files(r2, 2)
        _assert_no_predicate_views(r2)

        r2.downgrade("-1", delete_files=False)
        assert _reflected_predicate(r2) == original_predicate
        columns = {column["name"]: column for column in sa.inspect(r2.engine).get_columns("contacts")}
        assert isinstance(columns["score"]["type"], sa.Date)
        restored = new_test_runner(before, r2)
        assert restored.compute_changes() == []
        r2 = new_test_runner(after, restored)
        r2.upgrade()
        assert _reflected_predicate(r2) == updated_predicate
        assert r2.compute_changes() == []

    @pytest.mark.parametrize("full_text", [False, True])
    def test_same_predicate_sql_with_changed_type_is_recreated(self, new_test_runner, full_text):
        # The old DATE parser discards the time, making the predicates compare
        # equal. The TIMESTAMP index must retain the original noon cutoff.
        predicate = "score = '2020-01-03 12:00:00'"
        before = _partial_index_metadata(predicate, full_text=full_text)
        before.tables["contacts"].c.score.type = sa.Date()
        r = new_test_runner(before)
        r.run()
        original_predicate = _reflected_predicate(r)
        r.get_connection().execute(sa.text(
            "INSERT INTO contacts (id, owner_id, score) VALUES (1, 1, DATE '2020-01-03')"
        ))
        r.get_connection().commit()

        after = _partial_index_metadata(predicate, full_text=full_text)
        after.tables["contacts"].c.score.type = sa.TIMESTAMP()
        r2 = new_test_runner(after, r)
        r2.run()
        updated_predicate = _reflected_predicate(r2)
        assert "12:00:00" in updated_predicate
        columns = {column["name"]: column for column in sa.inspect(r2.engine).get_columns("contacts")}
        assert isinstance(columns["score"]["type"], sa.TIMESTAMP)
        assert r2.get_connection().execute(sa.text(
            "SELECT score::text FROM contacts"
        )).scalar_one() == "2020-01-03 00:00:00"
        r2.get_connection().commit()
        assert r2.compute_changes() == []
        r2.downgrade("-1", delete_files=False)
        assert _reflected_predicate(r2) == original_predicate
        restored = new_test_runner(before, r2)
        assert restored.compute_changes() == []
        r2 = new_test_runner(after, restored)
        r2.upgrade()
        assert _reflected_predicate(r2) == updated_predicate
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)

    @pytest.mark.parametrize("predicate", ["TRUE", "((TRUE::boolean))", "'yes'"])
    def test_true_predicate_with_unrelated_type_change_preserves_index_and_fk(self, new_test_runner, predicate):
        def metadata(score_type):
            result = _partial_index_metadata(predicate, unique=True)
            result.tables["contacts"].c.score.type = score_type
            sa.Table(
                "children", result,
                sa.Column("id", sa.Integer(), primary_key=True),
                sa.Column("owner_id", sa.Integer(), nullable=False),
                sa.ForeignKeyConstraint(["owner_id"], ["contacts.owner_id"], name="children_contact_fk"),
            )
            return result

        before = metadata(sa.Date())
        r = new_test_runner(before)
        r.run()
        r.get_connection().execute(sa.text(
            "INSERT INTO contacts (id, owner_id, score) VALUES (1, 10, DATE '2020-01-03')"
        ))
        r.get_connection().execute(before.tables["children"].insert(), {"id": 1, "owner_id": 10})
        identities_sql = sa.text(
            "SELECT 'contacts_active_idx'::regclass::oid, oid FROM pg_constraint "
            "WHERE conrelid = 'children'::regclass AND conname = 'children_contact_fk'"
        )
        identities = r.get_connection().execute(identities_sql).one()
        r.get_connection().commit()
        after = metadata(sa.TIMESTAMP())
        r2 = new_test_runner(after, r)
        r2.run()

        def assert_state(score_type):
            assert _reflected_predicate(r2) is None
            assert _reflected_partial_index(r2)["unique"]
            assert r2.get_connection().execute(identities_sql).one() == identities
            columns = {column["name"]: column for column in sa.inspect(r2.engine).get_columns("contacts")}
            assert isinstance(columns["score"]["type"], score_type)
            assert r2.get_connection().execute(sa.text(
                "SELECT contacts.id, score::date::text, children.owner_id "
                "FROM contacts JOIN children USING (owner_id)"
            )).all() == [(1, "2020-01-03", 10)]
            r2.get_connection().commit()

        assert_state(sa.TIMESTAMP)
        assert r2.compute_changes() == []
        r2.downgrade("-1", delete_files=False)
        assert_state(sa.Date)
        restored = new_test_runner(before, r2)
        assert restored.compute_changes() == []
        r2 = new_test_runner(after, restored)
        r2.upgrade()
        assert_state(sa.TIMESTAMP)
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)

    @pytest.mark.parametrize("change_predicate", [False, True])
    def test_foreign_key_action_changes_precede_seed_deletion(self, new_test_runner, change_predicate):
        def metadata(after):
            result = _partial_index_metadata(
                "owner_id > 0" if after and change_predicate else None,
                postgresql_with={"fillfactor": 80 if after else 70},
            )
            sa.Table("parents", result, sa.Column("id", sa.Integer(), primary_key=True))
            sa.Table(
                "children", result,
                sa.Column("id", sa.Integer(), primary_key=True),
                sa.Column("parent_id", sa.Integer(), nullable=False),
                sa.ForeignKeyConstraint(
                    ["parent_id"], ["parents.id"], name="children_parent_fk",
                    ondelete="CASCADE" if after else "RESTRICT",
                ),
            )
            result.info["data"] = {"public": {
                "parents": {"pkeys": ["id"], "rows": [] if after else [{"id": 1}]},
            }}
            return result

        before, after = metadata(False), metadata(True)
        r = new_test_runner(before)
        r.run()
        r.get_connection().execute(sa.text("INSERT INTO children VALUES (1, 1)"))
        r.get_connection().commit()
        r2 = new_test_runner(after, r)
        changes = r2.compute_changes()
        # Seed comparison reads rows on this connection; release those read
        # locks before Alembic executes DDL on its migration connection.
        r2.get_connection().commit()
        r2.revision(changes)
        r2.upgrade()

        def assert_state(upgraded):
            foreign_key = sa.inspect(r2.engine).get_foreign_keys("children")[0]
            assert foreign_key["options"]["ondelete"] == ("CASCADE" if upgraded else "RESTRICT")
            assert r2.get_connection().execute(sa.text("SELECT id FROM parents")).all() == (
                [] if upgraded else [(1,)]
            )
            assert r2.get_connection().execute(sa.text("SELECT id FROM children")).all() == []
            r2.get_connection().commit()

        assert_state(True)
        assert r2.compute_changes() == []
        r2.get_connection().commit()
        r2.downgrade("-1", delete_files=False)
        assert_state(False)
        restored = new_test_runner(before, r2)
        assert restored.compute_changes() == []
        # Cascaded rows are application data, so reseed a child to exercise replay.
        restored.get_connection().execute(sa.text("INSERT INTO children VALUES (2, 1)"))
        restored.get_connection().commit()
        r2 = new_test_runner(after, restored)
        r2.upgrade()
        assert_state(True)
        assert r2.compute_changes() == []

    def test_index_type_change_preserves_foreign_key_dependencies(self, new_test_runner):
        def metadata(score_type, fillfactor):
            result = _partial_index_metadata(None, unique=True, postgresql_with={"fillfactor": fillfactor})
            result.tables["contacts"].c.score.type = score_type
            result.tables["contacts"].append_column(sa.Column("parent_owner", sa.Integer()))
            return result

        before = metadata(sa.Date(), 70)
        r = new_test_runner(before)
        r.run()
        # The referenced UNIQUE index must exist before the FK is installed.
        r.get_connection().execute(sa.text(
            "ALTER TABLE contacts ADD CONSTRAINT contacts_parent_fk "
            "FOREIGN KEY (parent_owner) REFERENCES contacts(owner_id)"
        ))
        r.get_connection().execute(sa.text(
            "INSERT INTO contacts (id, owner_id, parent_owner, score) "
            "VALUES (1, 10, NULL, DATE '2020-01-03'), (2, 20, 10, DATE '2020-01-04')"
        ))
        r.get_connection().commit()
        before.tables["contacts"].append_constraint(sa.ForeignKeyConstraint(
            ["parent_owner"], ["contacts.owner_id"], name="contacts_parent_fk",
        ))
        assert r.compute_changes() == []

        after = metadata(sa.TIMESTAMP(), 80)
        r2 = new_test_runner(after, r)
        r2.run()

        def assert_state(r, score_type, fillfactor, has_foreign_key):
            index = _reflected_partial_index(r)
            assert index["unique"]
            assert index["dialect_options"]["postgresql_with"] == {"fillfactor": str(fillfactor)}
            inspector = sa.inspect(r.engine)
            columns = {column["name"]: column for column in inspector.get_columns("contacts")}
            assert isinstance(columns["score"]["type"], score_type)
            foreign_keys = inspector.get_foreign_keys("contacts")
            assert [fk["name"] for fk in foreign_keys] == (["contacts_parent_fk"] if has_foreign_key else [])
            if has_foreign_key:
                assert foreign_keys[0]["constrained_columns"] == ["parent_owner"]
                assert foreign_keys[0]["referred_columns"] == ["owner_id"]
            assert r.get_connection().execute(sa.text(
                "SELECT id, owner_id, parent_owner, score::date::text FROM contacts ORDER BY id"
            )).all() == [(1, 10, None, "2020-01-03"), (2, 20, 10, "2020-01-04")]
            r.get_connection().commit()

        assert_state(r2, sa.TIMESTAMP, 80, False)
        assert r2.compute_changes() == []
        r2.downgrade("-1", delete_files=False)
        assert_state(r2, sa.Date, 70, True)
        restored = new_test_runner(before, r2)
        assert restored.compute_changes() == []
        r2 = new_test_runner(after, restored)
        r2.upgrade()
        assert_state(r2, sa.TIMESTAMP, 80, False)
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)

    @pytest.mark.parametrize("child_name", ["a_children", "z_children"])
    @pytest.mark.parametrize("foreign_key_change", ["remove", "replace", "add"])
    def test_partial_index_change_orders_cross_table_foreign_keys(self, new_test_runner, child_name, foreign_key_change):
        def add_foreign_key(metadata, target_column):
            constraint = sa.ForeignKeyConstraint(
                ["owner_id"], [f"contacts.{target_column}"], name="children_contact_fk",
            )
            metadata.tables[child_name].append_constraint(constraint)
            return constraint

        def metadata(predicate, foreign_key=None):
            result = _partial_index_metadata(predicate, unique=True)
            sa.Table(
                child_name, result,
                sa.Column("id", sa.Integer(), primary_key=True),
                sa.Column("owner_id", sa.Integer(), nullable=False),
            )
            if foreign_key is not None:
                add_foreign_key(result, foreign_key)
            return result

        adding = foreign_key_change == "add"
        before = metadata("owner_id > 0" if adding else None)
        r = new_test_runner(before)
        r.run()
        if not adding:
            # Install the FK only after its referenced unique index exists.
            r.get_connection().execute(sa.schema.AddConstraint(add_foreign_key(before, "owner_id")))
        r.get_connection().execute(before.tables["contacts"].insert(), {"id": 1, "owner_id": 1})
        r.get_connection().execute(before.tables[child_name].insert(), {"id": 1, "owner_id": 1})
        r.get_connection().commit()
        assert r.compute_changes() == []
        original_predicate = _reflected_predicate(r)

        target = {"remove": None, "replace": "id", "add": "owner_id"}[foreign_key_change]
        after = metadata(None if adding else "owner_id > 0", target)
        r2 = new_test_runner(after, r)
        r2.run()
        updated_predicate = _reflected_predicate(r2)
        assert updated_predicate != original_predicate

        def assert_state(r, predicate, foreign_key):
            assert _reflected_predicate(r) == predicate
            assert _reflected_partial_index(r)["unique"]
            foreign_keys = sa.inspect(r.engine).get_foreign_keys(child_name)
            assert [fk["name"] for fk in foreign_keys] == (["children_contact_fk"] if foreign_key else [])
            if foreign_key:
                assert foreign_keys[0]["referred_table"] == "contacts"
                assert foreign_keys[0]["referred_columns"] == [foreign_key]
            assert r.get_connection().execute(sa.select(after.tables[child_name])).all() == [(1, 1)]
            assert r.get_connection().execute(sa.select(after.tables["contacts"].c.owner_id)).all() == [(1,)]
            r.get_connection().commit()

        assert_state(r2, updated_predicate, target)
        assert r2.compute_changes() == []
        r2.downgrade("-1", delete_files=False)
        assert_state(r2, original_predicate, None if adding else "owner_id")
        restored = new_test_runner(before, r2)
        assert restored.compute_changes() == []
        r2 = new_test_runner(after, restored)
        r2.upgrade()
        assert_state(r2, updated_predicate, target)
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)

    @pytest.mark.parametrize("child_name", ["a_children", "z_children"])
    @pytest.mark.parametrize("constraint_name", ["children_contact_fk", None])
    def test_new_table_foreign_key_waits_for_full_unique_index(self, new_test_runner, child_name, constraint_name):
        before = _partial_index_metadata("owner_id > 0", unique=True)
        r = new_test_runner(before)
        r.run()
        r.get_connection().execute(before.tables["contacts"].insert(), {"id": 1, "owner_id": 1})
        r.get_connection().commit()
        original_predicate = _reflected_predicate(r)

        after = _partial_index_metadata(None, unique=True)
        child = sa.Table(
            child_name, after,
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("owner_id", sa.Integer(), nullable=False),
            sa.UniqueConstraint("owner_id", name="children_owner_unique"),
            sa.ForeignKeyConstraint(
                ["owner_id"], ["contacts.owner_id"], name=constraint_name,
                ondelete="CASCADE", deferrable=True, initially="DEFERRED",
            ),
            comment="Child table metadata survives foreign key deferral",
        )
        r2 = new_test_runner(after, r)
        r2.run()

        def assert_child():
            inspector = sa.inspect(r2.engine)
            assert inspector.get_table_comment(child_name)["text"] == child.comment
            assert [constraint["name"] for constraint in inspector.get_unique_constraints(child_name)] == ["children_owner_unique"]
            foreign_keys = inspector.get_foreign_keys(child_name)
            assert len(foreign_keys) == 1
            if constraint_name is not None:
                assert foreign_keys[0]["name"] == constraint_name
            assert foreign_keys[0]["referred_columns"] == ["owner_id"]
            assert foreign_keys[0]["options"] == {"ondelete": "CASCADE", "deferrable": True, "initially": "DEFERRED"}
            assert _reflected_partial_index(r2)["unique"]
            assert _reflected_predicate(r2) is None

        assert_child()
        r2.get_connection().execute(child.insert(), {"id": 1, "owner_id": 1})
        r2.get_connection().commit()
        assert r2.compute_changes() == []
        r2.downgrade("-1", delete_files=False)
        assert not sa.inspect(r2.engine).has_table(child_name)
        assert _reflected_predicate(r2) == original_predicate
        assert r2.get_connection().execute(sa.select(after.tables["contacts"].c.owner_id)).all() == [(1,)]
        r2.get_connection().commit()
        restored = new_test_runner(before, r2)
        assert restored.compute_changes() == []
        r2 = new_test_runner(after, restored)
        r2.upgrade()
        assert_child()
        assert r2.get_connection().execute(sa.select(child)).all() == []
        r2.get_connection().commit()
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)

    def test_invalid_operator_without_pending_column_type_still_fails(self, new_test_runner):
        r = new_test_runner(_partial_index_metadata("score > 1"))
        r.run()
        r2 = new_test_runner(_partial_index_metadata("score > INTERVAL '1 day'"), r)
        with pytest.raises(sa.exc.ProgrammingError, match="operator does not exist: integer > interval"):
            r2.compute_changes()
        _assert_no_predicate_views(r2)

    @pytest.mark.parametrize("full_text", [False, True])
    @pytest.mark.parametrize("enum_schema", [None, "public"])
    def test_partial_index_predicate_with_pending_enum_values(self, new_test_runner, full_text, enum_schema):
        before = _enum_partial_index_metadata(
            ["active", "deleted"], "status = 'active'", full_text, schema=enum_schema,
        )
        r = new_test_runner(before)
        r.run()
        after = _enum_partial_index_metadata(
            ["active", "archived", "deleted", "purged"],
            "status IN ('active', 'archived', 'purged')", full_text, schema=enum_schema,
        )
        r2 = new_test_runner(after, r)
        changes = r2.compute_changes()
        assert [type(op) for op in changes] == [
            ops.AlterEnumOp, ops.AlterEnumOp, alembicops.ModifyTableOps,
        ]
        assert [(op.value, op.before) for op in changes[:2]] == [
            ("archived", "deleted"), ("purged", None),
        ]
        assert [type(op) for op in changes[2].ops] == (
            [ops.DropFullTextIndexOp, ops.CreateFullTextIndexOp] if full_text else
            [alembicops.DropIndexOp, alembicops.CreateIndexOp]
        )
        r2.revision()
        # Generating a migration must not apply pending enum values to the DB.
        assert sa.inspect(r2.engine).get_enums()[0]["labels"] == ["active", "deleted"]
        _assert_no_predicate_views(r2)
        r2.upgrade()
        assert sa.inspect(r2.engine).get_enums()[0]["labels"] == [
            "active", "archived", "deleted", "purged",
        ]
        for _ in range(2):
            assert r2.compute_changes() == []
            r2.run()
            testingutils.assert_num_files(r2, 2)
        _assert_no_predicate_views(r2)

        # Enum additions are intentionally irreversible; replay both generated
        # migrations from an empty DB instead of attempting to remove values.
        replay = new_test_runner(after, new_database=True)
        shutil.copytree(
            os.path.join(r2.get_schema_path(), "versions"),
            os.path.join(replay.get_schema_path(), "versions"), dirs_exist_ok=True,
        )
        replay.upgrade()
        assert replay.compute_changes() == []

    @pytest.mark.parametrize("enum_schema", ["Enum Types", "public"])
    @pytest.mark.parametrize("enum_name", ["Contact Status", "Contact % Status"])
    def test_pending_enum_predicate_resolves_search_path_identity(self, new_test_runner, enum_schema, enum_name):
        r = new_test_runner(sa.MetaData())
        connection = r.get_connection()
        schema = "Enum Types"
        connection.execute(sa.schema.CreateSchema(schema))
        for type_schema in (schema, "public"):
            postgresql.ENUM("active", name=enum_name, schema=type_schema).create(connection)
        connection.exec_driver_sql(
            f'SET LOCAL search_path TO {connection.dialect.identifier_preparer.quote_schema(schema)}, public'
        )
        before = _enum_partial_index_metadata(
            ["active"], "status = 'active'", schema=schema, name=enum_name,
        )
        before.create_all(connection)
        reflected = sa.Table("contacts", sa.MetaData(), autoload_with=connection)
        assert reflected.c.status.type.schema is None
        after = _enum_partial_index_metadata(
            ["active", "archived"], "status = 'archived'", schema=enum_schema, name=enum_name,
        )
        context = AutogenContext(MigrationContext.configure(connection), metadata=after)
        result = alembicops.ModifyTableOps("contacts", [])
        if enum_schema == schema:
            compare._compare_indexes(context, result, None, "contacts", reflected, after.tables["contacts"])
            assert [type(op) for op in result.ops] == [alembicops.DropIndexOp, alembicops.CreateIndexOp]
        else:
            # A pending label on the shadowed public enum does not change the
            # actual column's type, so this invalid predicate must still fail.
            with pytest.raises(sa.exc.DataError, match="invalid input value for enum"):
                compare._compare_indexes(context, result, None, "contacts", reflected, after.tables["contacts"])
        _assert_no_predicate_views(r)

    @pytest.mark.parametrize("index_change", ["predicate", "columns", "full_text"])
    @pytest.mark.parametrize("command", ["downgrade", "squash"])
    def test_irreversible_enum_downgrade_preserves_concurrent_index(self, new_test_runner, index_change, command):
        full_text = index_change == "full_text"

        def metadata(values, predicate, change_columns=False):
            result = _enum_partial_index_metadata(values, predicate, full_text)
            table = result.tables["contacts"]
            if change_columns:
                table.indexes.clear()
                sa.Index("contacts_active_idx", table.c.owner_id, table.c.score, postgresql_where=sa.text(predicate))
            index = next(iter(table.indexes))
            if full_text:
                index.info["postgresql_concurrently"] = True
            else:
                index.kwargs["postgresql_concurrently"] = True
                index.unique = True
            return result

        r = new_test_runner(metadata(["active"], "status = 'active'"))
        r.run()
        predicate = "status = 'active'" if index_change == "columns" else "status IN ('active', 'archived')"
        r2 = new_test_runner(metadata(["active", "archived"], predicate, index_change == "columns"), r)
        r2.run()
        connection = r2.get_connection()
        connection.execute(sa.text(
            "INSERT INTO contacts (id, owner_id, score, status) VALUES (1, 10, 1, 'active')"
        ))

        def index_state():
            return connection.execute(sa.text(
                "SELECT indexrelid::oid, pg_get_indexdef(indexrelid), indisvalid, indisunique "
                "FROM pg_index WHERE indexrelid = to_regclass('contacts_active_idx')"
            )).all()

        original_index = index_state()
        assert len(original_index) == 1 and original_index[0].indisvalid
        revision = connection.execute(sa.text("SELECT version_num FROM alembic_version")).scalar_one()
        connection.commit()
        with pytest.raises(ValueError, match="operation is not reversible"):
            if command == "downgrade":
                r2.downgrade("-1", delete_files=False)
            else:
                r2.squash_n(2)

        # Concurrent DDL commits independently: a later exception cannot restore
        # a dropped index. Reject before touching its identity or uniqueness.
        assert index_state() == original_index
        assert connection.execute(sa.text("SELECT version_num FROM alembic_version")).scalar_one() == revision
        assert connection.execute(sa.text("SELECT id, owner_id, score, status FROM contacts")).all() == [(1, 10, 1, "active")]
        assert sa.inspect(r2.engine).get_enums()[0]["labels"] == ["active", "archived"]
        if not full_text:
            with pytest.raises(sa.exc.IntegrityError):
                with connection.begin_nested():
                    connection.execute(sa.text(
                        "INSERT INTO contacts (id, owner_id, score, status) VALUES (2, 10, 1, 'active')"
                    ))
        connection.commit()
        testingutils.assert_num_files(r2, 2)
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)

    def test_pending_enum_values_leave_unchanged_predicate_alone(self, new_test_runner):
        r = new_test_runner(_enum_partial_index_metadata(["active"], "status = 'active'"))
        r.run()
        r2 = new_test_runner(
            _enum_partial_index_metadata(["active", "archived"], "status = 'active'"), r,
        )
        assert [type(op) for op in r2.compute_changes()] == [ops.AlterEnumOp]
        r2.run()
        assert r2.compute_changes() == []

    @pytest.mark.parametrize("enum_schema", [None, "public"])
    def test_invalid_enum_predicate_without_pending_type_change_still_fails(self, new_test_runner, enum_schema):
        r = new_test_runner(_enum_partial_index_metadata(
            ["active"], "status = 'active'", schema=enum_schema,
        ))
        r.run()
        r2 = new_test_runner(
            _enum_partial_index_metadata(["active"], "status = 'typo'", schema=enum_schema), r,
        )
        with pytest.raises(sa.exc.DataError, match="invalid input value for enum"):
            r2.compute_changes()
        _assert_no_predicate_views(r2)

    def test_partial_index_predicate_preserves_percent_literals(self, new_test_runner):
        metadata = _partial_index_metadata("status = '100%'")
        r = new_test_runner(metadata)
        r.run()
        assert _reflected_predicate(r) == "(status = '100%'::text)"
        assert r.compute_changes() == []
        _assert_no_predicate_views(r)
        r2 = new_test_runner(_partial_index_metadata("status = '100%%'"), r)
        assert len(r2.compute_changes()) == 1
        _assert_no_predicate_views(r2)

    def test_schema_qualified_index_predicate_change(self, new_test_runner):
        r = new_test_runner(sa.MetaData())
        connection = r.get_connection()
        schema = "Private Contacts"
        connection.execute(sa.schema.CreateSchema(schema))

        def table(predicate):
            metadata = _partial_index_metadata(predicate, unique=True)
            return metadata.tables["contacts"].to_metadata(sa.MetaData(), schema=schema)

        before = table("deleted_at IS NULL")
        before.create(connection)
        after = table("deleted_at IS NOT NULL AND status = 'active'")
        context = AutogenContext(MigrationContext.configure(connection))

        def changes(metadata_table):
            reflected = sa.Table("contacts", sa.MetaData(), schema=schema, autoload_with=connection)
            result = alembicops.ModifyTableOps("contacts", [], schema=schema)
            compare._compare_indexes(context, result, schema, "contacts", reflected, metadata_table)
            return result.ops

        replacement = changes(after)
        assert [type(op) for op in replacement] == [alembicops.DropIndexOp, alembicops.CreateIndexOp]
        assert all(op.schema == schema for op in replacement)
        operations = Operations(context.migration_context)
        for op in replacement:
            operations.invoke(op)
        assert changes(after) == []
        for op in reversed(replacement):
            operations.invoke(op.reverse())
        assert changes(before) == []
        _assert_no_predicate_views(r)

    def test_partial_index_preserves_operator_class_and_storage(self, new_test_runner):
        options = dict(
            columns=("status",),
            postgresql_ops={"status": "text_pattern_ops"},
            postgresql_with={"fillfactor": 70},
        )
        r = _assert_partial_index_change(
            new_test_runner,
            _partial_index_metadata("deleted_at IS NULL", **options),
            _partial_index_metadata("deleted_at IS NOT NULL", **options),
        )
        index = _reflected_partial_index(r)
        assert index["dialect_options"]["postgresql_ops"] == {"status": "text_pattern_ops"}
        assert index["dialect_options"]["postgresql_with"] == {"fillfactor": "70"}

    def test_partial_index_predicate_references_new_column(self, new_test_runner):
        r = new_test_runner(_partial_index_metadata("deleted_at IS NULL"))
        r.run()
        after = _partial_index_metadata("deleted_at IS NULL AND archived_at IS NULL")
        after.tables["contacts"].append_column(sa.Column("archived_at", sa.TIMESTAMP()))
        r2 = new_test_runner(after, r)
        changes = r2.compute_changes()
        assert len(changes) == 1
        assert [type(op) for op in changes[0].ops] == [
            alembicops.AddColumnOp, alembicops.DropIndexOp, alembicops.CreateIndexOp,
        ]
        _assert_no_predicate_views(r2)
        r2.run()
        assert "archived_at IS NULL" in _reflected_predicate(r2)
        assert r2.compute_changes() == []
        _assert_no_predicate_views(r2)

    @pytest.mark.parametrize("before,after", [
        (None, "bio IS NULL"),
        ("bio IS NULL", None),
        ("bio IS NULL", "bio IS NOT NULL AND first_name = '100%'"),
        ("TRUE", "NULL"),
        ("'false'", "TRUE"),
    ])
    def test_full_text_index_predicate_change(self, new_test_runner, before, after):
        def metadata(predicate):
            result = conftest.metadata_with_base_table_restored()
            conftest.metadata_with_multicolumn_fulltext_search_index(result)
            index = next(iter(result.tables["accounts"].indexes))
            if predicate is not None:
                index.info["postgresql_where"] = predicate
            return result

        def reflected_predicate(r):
            r.get_connection().commit()
            return r.get_connection().execute(sa.text(
                "SELECT pg_get_expr(indpred, indrelid) FROM pg_index "
                "WHERE indexrelid = 'accounts_full_text_idx'::regclass"
            )).scalar_one()

        r = new_test_runner(metadata(before))
        r.run()
        original = reflected_predicate(r)
        assert r.compute_changes() == []
        r2 = new_test_runner(metadata(after), r)
        changes = r2.compute_changes()
        assert len(changes) == 1
        assert [type(op) for op in changes[0].ops] == [
            ops.DropFullTextIndexOp, ops.CreateFullTextIndexOp,
        ]
        r2.run()
        updated = reflected_predicate(r2)
        assert updated != original
        for _ in range(2):
            assert r2.compute_changes() == []
            _assert_no_predicate_views(r2)
            r2.run()
            testingutils.assert_num_files(r2, 2)
        r2.downgrade("-1", delete_files=False)
        assert reflected_predicate(r2) == original
        r2.upgrade()
        assert reflected_predicate(r2) == updated
        assert r2.compute_changes() == []

    # only in postgres because modifying columns not supported by Sqlite
    @pytest.mark.usefixtures("metadata_with_table")
    @pytest.mark.parametrize(
        "new_metadata_func, expected_message",
        [
            (conftest.metadata_with_table_text_changed,
             "modify column email_address type from VARCHAR(255) to TEXT"),
            (conftest.metadata_with_timestamp_changed,
             "modify column created_at type from DATE to TIMESTAMP"),
            (conftest.metadata_with_nullable_changed,
             "modify nullable value of column last_name from False to True"),
            (conftest.metadata_with_nullable_changed_to_false,
             "modify nullable value of column bio from True to False"),
        ])
    def test_column_attr_change(self, new_test_runner, metadata_with_table, new_metadata_func, expected_message):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        # recreate runner with last path and modified metadata
        new_metadata_func(metadata_with_table)
        r2 = new_test_runner(metadata_with_table, r)

        diff = r2.compute_changes()

        assert len(diff) == 1

        assert r2.revision_message() == expected_message

        r2.run()

        testingutils.validate_metadata_after_change(r2, metadata_with_table)

    def test_custom_postgres_type_noop(self, new_test_runner):
        metadata = sa.MetaData()
        sa.Table(
            "locations",
            metadata,
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("location", schema_item.CustomSQLAlchemyType("point"), nullable=False),
            sa.PrimaryKeyConstraint("id", name="locations_pkey"),
        )

        r = new_test_runner(metadata)
        r.run()
        testingutils.assert_num_files(r, 1)
        testingutils.assert_num_tables(r, 2, ['alembic_version', 'locations'])

        reflected_type = runner.Runner._get_reflected_postgres_column_type(
            r.get_connection(),
            "locations",
            "location",
            None,
        )
        assert runner.Runner._normalize_postgres_type(reflected_type) == "point"

        r2 = new_test_runner(metadata, r)
        assert len(r2.compute_changes()) == 0

    def test_change_index_ops_and_storage_params(self, new_test_runner):
        metadata = sa.MetaData()
        table = sa.Table(
            "accounts",
            metadata,
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("first_name", sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint("id", name="accounts_pkey"),
        )
        sa.Index(
            "accounts_first_name_pattern_idx",
            table.c.first_name,
            postgresql_using="btree",
            postgresql_ops={"first_name": "text_pattern_ops"},
            postgresql_with={"fillfactor": 70},
        )

        r = new_test_runner(metadata)
        r.run()
        testingutils.assert_num_files(r, 1)
        testingutils.assert_num_tables(r, 2, ['accounts', 'alembic_version'])

        index = next(idx for idx in table.indexes if idx.name == "accounts_first_name_pattern_idx")
        index.kwargs["postgresql_with"] = {"fillfactor": 80}

        r2 = new_test_runner(metadata, r)
        diff = r2.compute_changes()

        assert len(diff) == 1
        assert isinstance(diff[0], alembicops.ModifyTableOps)
        modify_op = diff[0]
        assert len(modify_op.ops) == 2
        assert isinstance(modify_op.ops[0], alembicops.DropIndexOp)
        assert isinstance(modify_op.ops[1], alembicops.CreateIndexOp)

        r2.run()

        with open(_get_revision_file(r2), "r") as f:
            contents = f.read()
        assert "text_pattern_ops" in contents
        assert "fillfactor" in contents

        row = r2.get_connection().execute(
            sa.text("select indexdef from pg_indexes where indexname = 'accounts_first_name_pattern_idx'")
        ).fetchone()
        assert row is not None
        indexdef = row._asdict()["indexdef"]
        assert "text_pattern_ops" in indexdef
        assert "fillfactor='80'" in indexdef

        r3 = new_test_runner(metadata, r2)
        assert len(r3.compute_changes()) == 0

    @pytest.mark.usefixtures("address_metadata_table_fixture")
    def test_server_default_no_change_string(self, new_test_runner, address_metadata_table_fixture):
        r = new_test_runner(address_metadata_table_fixture)

        testingutils.run_and_validate_with_standard_metadata_tables(
            r, address_metadata_table_fixture, ['addresses'])

        conftest.identity_metadata_func(address_metadata_table_fixture)

        r2 = new_test_runner(address_metadata_table_fixture, r)
        diff = r2.compute_changes()

        # nothing changed, we should have no changes
        assert len(diff) == 0
        
    @pytest.mark.usefixtures("metadata_with_jsonb_column_fixture")
    def test_server_default_no_real_change_json(self, new_test_runner, metadata_with_jsonb_column_fixture):
        r = new_test_runner(metadata_with_jsonb_column_fixture)

        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_jsonb_column_fixture, ['tbl'])


        conftest._metadata_with_server_default_changed(metadata_with_jsonb_column_fixture, 'col', 'tbl', '{"col":"val"}')

        r2 = new_test_runner(metadata_with_jsonb_column_fixture, r)
        diff = r2.compute_changes()

        # 1 change. add server default
        assert len(diff) == 1
        
        r2.run()
        testingutils.assert_num_files(r2, 2)
        
        # fix the json 
        conftest._metadata_with_server_default_changed(metadata_with_jsonb_column_fixture, 'col', 'tbl', '{"col": "val"}')

        r3 = new_test_runner(metadata_with_jsonb_column_fixture, r2)
        diff = r3.compute_changes()

        # nothing changed, we should have no changes
        assert len(diff) == 0
        
        r3.run()
        testingutils.assert_num_files(r3, 2)
        
        r3.run()
        testingutils.assert_num_files(r3, 2)



    @pytest.mark.parametrize(
        "new_metadata_func, table_name, change_metadata_func, expected_message",
        [
            (
                conftest.metadata_with_base_table_restored,
                'accounts',
                conftest.metadata_with_server_default_changed_int,
                "modify server_default value of column meaning_of_life from 42 to 35",
            ),
            (
                conftest.metadata_with_base_table_restored,
                'accounts',
                conftest.metadata_with_server_default_changed_bool,
                "modify server_default value of column email_verified from false to TRUE"
            ),
            (
                conftest.metadata_with_base_table_restored,
                'accounts',
                conftest.metadata_with_created_at_default_changed,
                "modify server_default value of column created_at from None to now()"
            ),
            (
                conftest.address_metadata_table,
                'addresses',
                conftest.metadata_with_server_default_changed_string,
                "modify server_default value of column country from US to UK",
            ),
            (
                conftest.address_metadata_table,
                'addresses',
                conftest.metadata_with_server_default_dropped,
                "modify server_default value of column country from US to None",
            ),
            (
                conftest.metadata_with_timestamp_column,
                'tbl',
                conftest.metadata_with_server_default_changed_timestamp,
                'modify server_default value of column col from None to %s' % conftest.timestamp_date_in_time_utc()
            ),
            (
                conftest.metadata_with_timestamp_column,
                'tbl',
                conftest.metadata_with_server_default_changed_timestamp_decimal,
                'modify server_default value of column col from None to %s' % conftest.timestamp_decimal_python_utc()
            ),
            (
                conftest.metadata_with_timestamp_server_default_to_start,
                'tbl',
                conftest.metadata_with_server_default_changed_timestamp_decimal,
                'modify server_default value of column col from %s to %s' % (
                    conftest.timestamp_date_in_time_utc(), conftest.timestamp_decimal_python_utc())
            ),
            (
                conftest.metadata_with_timestamptz_column,
                'tbl',
                conftest.metadata_with_server_default_changed_timestamp_decimal,
                'modify server_default value of column col from None to %s' % conftest.timestamp_decimal_python_utc()
            ),
            (
                conftest.metadata_with_timestamptz_column,
                'tbl',
                conftest.metadata_with_server_default_changed_timestamptz,
                'modify server_default value of column col from None to %s' % conftest.timestamptz_date_in_time_utc()
            ),
            (
                conftest.metadata_with_bigint_column,
                'tbl',
                conftest.metadata_with_server_default_changed_bigint,
                'modify server_default value of column col from None to %s' % conftest.int_date_in_time()
            ),
            (
                conftest.metadata_with_date_column,
                'tbl',
                conftest.metadata_with_server_default_changed_date,
                'modify server_default value of column col from None to 2020-01-01',
            ),
            (
                conftest.metadata_with_time_column,
                'tbl',
                conftest.metadata_with_server_default_changed_time,
                'modify server_default value of column col from None to 08:00:00',
            ),
            (
                conftest.metadata_with_timetz_column,
                'tbl',
                conftest.metadata_with_server_default_changed_timetz,
                'modify server_default value of column col from None to 08:00:00-05',
            ),
            (
                conftest.metadata_with_server_default_timetz,
                'tbl',
                conftest.metadata_with_server_default_changed_timetz2,
                # changing timezone is a change
                'modify server_default value of column col from 08:00:00-05 to 08:00:00-08',
            ),
            (
                conftest.metadata_with_jsonb_column,
                'tbl',
                conftest.metadata_with_server_default_changed_jsonb,
                'modify server_default value of column col from None to %s' % conftest.server_default_json_value(),
            ),
            (
                conftest.metadata_with_jsonb_column,
                'tbl',
                conftest.metadata_with_server_default_changed_json,
                'modify server_default value of column col from None to %s' % conftest.server_default_json_value(),
            ),
            (
                conftest.metadata_with_jsonb_column,
                'tbl',
                conftest.metadata_with_server_default_changed_jsonb_array,
                'modify server_default value of column col from None to %s' % conftest.server_default_json_array_value(),
            ),
            (
                conftest.metadata_with_string_list_column,
                'tbl',
                conftest.metadata_with_server_default_changed_string_list,
                'modify server_default value of column col from None to %s' % conftest.server_default_string_list_value(),
            ),
            (
                conftest.metadata_with_int_list_column,
                'tbl',
                conftest.metadata_with_server_default_changed_int_list,
                'modify server_default value of column col from None to %s' % conftest.server_default_int_list_value(),
            ),
            (
                conftest.metadata_with_enum_col,
                'accounts',
                conftest.metadata_with_server_default_changed_enum_type,
                'modify server_default value of column rainbow from None to violet',
            ),
            (
                conftest.metadata_with_uuid_col,
                'accounts',
                conftest.metadata_with_server_default_changed_uuid_type,
                "modify server_default value of column other_id from None to %s" % str(
                    conftest.FOLLOWERS_EDGE),
            ),
            (
                conftest.metadata_with_uuid_col,
                'accounts',
                conftest.metadata_with_server_default_changed_uuid_type_in_practice,
                "modify server_default value of column other_id from None to %s" % str(
                    conftest.FOLLOWERS_EDGE),
            ),
            (
                # comparing string
                conftest.metdata_enum_table,
                'request_statuses',
                conftest.metadata_with_server_default_changed_string_type,
                "modify server_default value of column status from None to %s" % 'hello',
            ),
        ])
    def test_server_default_change(self, new_test_runner, new_metadata_func, table_name, change_metadata_func, expected_message):
        metadata = new_metadata_func()
        r = new_test_runner(metadata)

        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata, [table_name])

        change_metadata_func(metadata)

        r2 = new_test_runner(metadata, r)
        diff = r2.compute_changes()

        assert len(diff) == 1

        assert r2.revision_message() == expected_message
        r2.run()

        testingutils.validate_metadata_after_change(r2, metadata)

        r3 = new_test_runner(metadata, r2)
        diff = r3.compute_changes()

        assert len(diff) == 0
        
    @pytest.mark.parametrize(
    "new_metadata_func, table_name, seed_table_func, change_metadata_func, expected_message",
    [

        (
            conftest.metadata_arrays_table,
            'tbl',
            conftest.metadata_arrays_table_rows,
            conftest.metadata_with_server_default_changed_uuid_list,
            'modify server_default value of column uuid_list from None to %s\nmodify nullable value of column uuid_list from True to False' % '{}',
        )
    ])
    def test_server_default_plus_nullable_change(self, new_test_runner, new_metadata_func, table_name, seed_table_func, change_metadata_func, expected_message):
        metadata = new_metadata_func()
        r = new_test_runner(metadata)

        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata, [table_name])

        conn = r.get_connection()
        for row in seed_table_func():
            conn.execute(sa.text("insert into tbl (id, uuid_list) values (:id, :uuid_list)"), {
                'id': row['id'],
                'uuid_list': row['uuid_list'],
            })

        change_metadata_func(metadata)

        r2 = new_test_runner(metadata, r)
        with pytest.raises(ValueError, match="Can't effectively do this in one step"):
            r2.compute_changes()

        with pytest.raises(ValueError, match="Can't effectively do this in one step"):
            r2.run()


    def test_field_with_server_default_uuid_to_start(self, new_test_runner):
        metadata = conftest.metadata_with_uuid_col()

        metadata = conftest.metadata_with_server_default_changed_uuid_type_in_practice(
            metadata)

        r = new_test_runner(metadata)

        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata, ['accounts'])

        r2 = new_test_runner(metadata, r)
        diff = r2.compute_changes()

        # alter_op =diff[0].ops[0]
        # print(alter_op.modify_server_default)

        assert len(diff) == 0
        testingutils.validate_metadata_after_change(r2, metadata)
        r2.run()

    # only in postgres because "No support for ALTER of constraints in SQLite dialect"

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_unique_constraint_added(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_table, conftest.metadata_with_unique_constraint_added)

        message = r2.revision_message()
        assert message == "add unique constraint accounts_unique_email_address"

        r2.run()

        # should have the expected files with the expected tables
        testingutils.assert_num_files(r2, 2)
        testingutils.assert_num_tables(r2, 2, ['accounts', 'alembic_version'])
        testingutils.validate_metadata_after_change(r2, r2.get_metadata())

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_check_constraint_added_and_removed(self, new_test_runner, metadata_with_table):
        testingutils.make_changes_and_restore(
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_constraint_added_after,
            "add constraint meaning_of_life_correct to accounts",
            "drop constraint meaning_of_life_correct from accounts"
        )

    @pytest.mark.usefixtures('metadata_with_enum_type')
    def test_enum_type(self, new_test_runner, metadata_with_enum_type):
        r = new_test_runner(metadata_with_enum_type)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_enum_type)

    @pytest.mark.usefixtures("metadata_with_enum_type")
    @pytest.mark.parametrize(
        'new_metadata_func, expected_diff',
        [
            (conftest.metadata_with_new_enum_value, 1),
            (conftest.metadata_with_multiple_new_enum_values, 2),
            (conftest.metadata_with_enum_value_before_first_pos, 1),
            (conftest.metadata_with_multiple_new_enum_values_at_diff_pos, 2),
            (conftest.metadata_with_multiple_new_values_before, 2),
        ]
    )
    def test_enum_additions(self, new_test_runner: Callable[[Any, Any | None], runner.Runner], metadata_with_enum_type, new_metadata_func, expected_diff):
        r = new_test_runner(metadata_with_enum_type)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_enum_type)

        new_metadata_func(metadata_with_enum_type)
        r2 = new_test_runner(metadata_with_enum_type, r)

        diff = r2.compute_changes()

        assert len(diff) == expected_diff

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(
            r2, metadata_with_enum_type)

    @ pytest.mark.usefixtures("metadata_with_enum_type")
    def test_remove_enum_value(self, new_test_runner, metadata_with_enum_type):
        r = new_test_runner(metadata_with_enum_type)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_enum_type)

        conftest.metadata_with_removed_enum_value(metadata_with_enum_type)
        r2 = new_test_runner(metadata_with_enum_type, r)

        with pytest.raises(ValueError, match="postgres doesn't support enum removals"):
            r2.compute_changes()

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_remove_column(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        new_metadata = conftest.metadata_with_removed_column()
        r2 = testingutils.new_runner_from_old(
            r, new_test_runner, new_metadata)

        diff = r2.compute_changes()

        exp_message = 'drop column meaning_of_life from table accounts'
        assert r2.revision_message() == exp_message
        assert len(diff) == 1

        d = Diff(diff)
        changes = d.changes()
        assert len(changes) == 1
        l = changes.get('accounts')
        exp_change = {
            'change': ChangeType.DROP_COLUMN,
            'desc': exp_message,
            'col': 'meaning_of_life',
        }
        assert len(l) == 1
        assert l[0] == exp_change
        d2 = Diff(diff, group_by_table=False)
        assert d2.list_changes() == [exp_change]

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, new_metadata)

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_add_multiple_cols(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        r2 = testingutils.new_runner_from_old(r, new_test_runner, conftest.metadata_with_cols_added_to_table(
            metadata_with_table))

        diff = r2.compute_changes()

        d = Diff(diff)
        changes = d.changes()
        assert len(changes) == 1
        l = changes.get('accounts')
        assert len(l) == 2
        for change in l:
            assert change['change'] == ChangeType.ADD_COLUMN
            assert change['col'] in ['new_column', 'rainbow']

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_new_enum_column_added_then_removed(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        # add column with enum
        new_metadata = conftest.metadata_with_new_enum_column()
        r2 = testingutils.new_runner_from_old(
            r,
            new_test_runner,
            new_metadata
        )

        diff = r2.compute_changes()

        assert len(diff) == 2

        d = Diff(diff)
        changes = d.changes()
        assert len(changes) == 2
        l = changes.get('accounts')
        assert len(l) == 1
        assert l[0] == {
            'change': ChangeType.ADD_COLUMN,
            'desc': 'add column rainbow to table accounts',
            'col': 'rainbow',
        }

        l2 = changes.get('enum_schema')
        assert len(l2) == 1
        assert l2[0] == {
            'change': ChangeType.ADD_ENUM,
            'desc': 'add enum rainbow_type',
        }

        add_enum = [op for op in diff if isinstance(op, ops.AddEnumOp)]
        modify_table_ops = [op for op in diff if isinstance(
            op, alembicops.ModifyTableOps)]
        assert len(add_enum) == 1
        assert len(modify_table_ops) == 1

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, new_metadata)

        # drop column with enum
        r3 = new_test_runner(metadata_with_table, r)
        diff = r3.compute_changes()

        assert len(diff) == 2

        drop_enum = [op for op in diff if isinstance(op, ops.DropEnumOp)]
        modify_table_ops = [op for op in diff if isinstance(
            op, alembicops.ModifyTableOps)]

        assert len(drop_enum) == 1
        assert len(modify_table_ops) == 1

        r3.run()
        testingutils.assert_num_files(r3, 3)
        testingutils.validate_metadata_after_change(r3, metadata_with_table)

    @ pytest.mark.usefixtures("metadata_with_enum_type")
    def test_drop_table_with_enum(self, new_test_runner, metadata_with_enum_type):
        r = new_test_runner(metadata_with_enum_type)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_enum_type)

        # no tables
        new_metadata = sa.MetaData()
        r2 = testingutils.new_runner_from_old(
            r,
            new_test_runner,
            new_metadata
        )

        diff = r2.compute_changes()

        assert len(diff) == 2

        drop_enum = [op for op in diff if isinstance(op, ops.DropEnumOp)]
        drop_table = [op for op in diff if isinstance(
            op, alembicops.DropTableOp)]
        assert len(drop_enum) == 1
        assert len(drop_table) == 1

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, new_metadata)

    @ pytest.mark.usefixtures("metadata_with_arrays")
    def test_tables_with_arrays(self, new_test_runner, metadata_with_arrays):
        r = new_test_runner(metadata_with_arrays)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_arrays, new_table_names=['tbl'])

    @ pytest.mark.usefixtures("metadata_with_arrays")
    def test_change_array_index_type_explicit(self, new_test_runner, metadata_with_arrays):
        r = new_test_runner(metadata_with_arrays)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_arrays, new_table_names=['tbl'])

        t = r.get_metadata().tables.get('tbl')
        indexes = {
            index.name: index for index in t.indexes}

        index = indexes.get('tbl_float_list_idx')
        assert index.kwargs.get('postgresql_using') == 'btree'
        index.kwargs['postgresql_using'] = 'gin'
        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_arrays, lambda _: t)

        diff = r2.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], alembicops.ModifyTableOps)
        modify_op = diff[0]
        assert len(modify_op.ops) == 2
        # we drop and recreate index
        assert isinstance(modify_op.ops[0], alembicops.DropIndexOp)
        assert isinstance(modify_op.ops[1], alembicops.CreateIndexOp)

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, r2.get_metadata())

    @ pytest.mark.usefixtures("metadata_with_arrays")
    def test_change_array_index_type_no_explicit(self, new_test_runner, metadata_with_arrays):
        r = new_test_runner(metadata_with_arrays)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_arrays, new_table_names=['tbl'])

        t = r.get_metadata().tables.get('tbl')
        indexes = {
            index.name: index for index in t.indexes}

        index = indexes.get('tbl_date_list_idx')
        assert index.kwargs.get('postgresql_using') == False
        index.kwargs['postgresql_using'] = 'gin'
        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_arrays, lambda _: t)

        diff = r2.compute_changes()
        assert len(diff) == 1
        r2.run()
        assert isinstance(diff[0], alembicops.ModifyTableOps)
        modify_op = diff[0]
        assert len(modify_op.ops) == 2
        # we drop and recreate index
        assert isinstance(modify_op.ops[0], alembicops.DropIndexOp)
        assert isinstance(modify_op.ops[1], alembicops.CreateIndexOp)

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, r2.get_metadata())

    @ pytest.mark.usefixtures("metadata_with_arrays")
    def test_change_array_index_type_implicit_explicit_btree(self, new_test_runner, metadata_with_arrays):
        r = new_test_runner(metadata_with_arrays)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_arrays, new_table_names=['tbl'])

        t = r.get_metadata().tables.get('tbl')
        indexes = {
            index.name: index for index in t.indexes}

        index = indexes.get('tbl_date_list_idx')
        assert index.kwargs.get('postgresql_using') == False
        index.kwargs['postgresql_using'] = 'btree'
        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_arrays, lambda _: t)

        diff = r2.compute_changes()
        assert len(diff) == 0

        r2.run()
        testingutils.assert_num_files(r2, 1)
        testingutils.validate_metadata_after_change(r2, r2.get_metadata())

    @ pytest.mark.usefixtures("metadata_with_json")
    def test_tables_with_json(self, new_test_runner, metadata_with_json):
        r = new_test_runner(metadata_with_json)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_json, new_table_names=['tbl'])

    @ pytest.mark.usefixtures("metadata_with_json")
    def test_change_jsonb_index_type_explicit(self, new_test_runner, metadata_with_json):
        r = new_test_runner(metadata_with_json)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_json, new_table_names=['tbl'])

        t = r.get_metadata().tables.get('tbl')
        indexes = {
            index.name: index for index in t.indexes}

        index = indexes.get('tbl_nullable_jsonb_idx')
        assert index.kwargs.get('postgresql_using') == 'btree'
        index.kwargs['postgresql_using'] = 'gin'
        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_json, lambda _: t)

        diff = r2.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], alembicops.ModifyTableOps)
        modify_op = diff[0]
        assert len(modify_op.ops) == 2
        # we drop and recreate index
        assert isinstance(modify_op.ops[0], alembicops.DropIndexOp)
        assert isinstance(modify_op.ops[1], alembicops.CreateIndexOp)

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, r2.get_metadata())

    @ pytest.mark.usefixtures("metadata_with_json")
    def test_change_jsonb_index_type_no_explicit(self, new_test_runner, metadata_with_json):
        r = new_test_runner(metadata_with_json)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_json, new_table_names=['tbl'])

        t = r.get_metadata().tables.get('tbl')
        indexes = {
            index.name: index for index in t.indexes}

        index = indexes.get('tbl_default_jsonb_idx')
        assert index.kwargs.get('postgresql_using') == False
        index.kwargs['postgresql_using'] = 'gin'
        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_json, lambda _: t)

        diff = r2.compute_changes()
        assert len(diff) == 1
        r2.run()
        assert isinstance(diff[0], alembicops.ModifyTableOps)
        modify_op = diff[0]
        assert len(modify_op.ops) == 2
        # we drop and recreate index
        assert isinstance(modify_op.ops[0], alembicops.DropIndexOp)
        assert isinstance(modify_op.ops[1], alembicops.CreateIndexOp)

        r2.run()
        testingutils.assert_num_files(r2, 2)
        testingutils.validate_metadata_after_change(r2, r2.get_metadata())

    @ pytest.mark.usefixtures("metadata_with_json")
    def test_change_jsonb_index_type_implicit_explicit_btree(self, new_test_runner, metadata_with_json):
        r = new_test_runner(metadata_with_json)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_json, new_table_names=['tbl'])

        t = r.get_metadata().tables.get('tbl')
        indexes = {
            index.name: index for index in t.indexes}

        index = indexes.get('tbl_default_jsonb_idx')
        assert index.kwargs.get('postgresql_using') == False
        index.kwargs['postgresql_using'] = 'btree'
        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_json, lambda _: t)

        diff = r2.compute_changes()
        assert len(diff) == 0

        r2.run()
        testingutils.assert_num_files(r2, 1)
        testingutils.validate_metadata_after_change(r2, r2.get_metadata())

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_full_text_index_added_and_removed(self, new_test_runner, metadata_with_table):
        testingutils.make_changes_and_restore(
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_fulltext_search_index,
            "add full text index accounts_first_name_idx to accounts",
            "drop full text index accounts_first_name_idx from accounts",
            # skip validation because of complications with idx
            validate_schema=False
        )

    def test_multi_col_full_text_create(self, new_test_runner, metadata_with_multicolumn_fulltext_search):
        r = new_test_runner(
            metadata_with_multicolumn_fulltext_search)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_multicolumn_fulltext_search)
        assert r.compute_changes() == []

    def test_multi_col_coalesce_full_text_create_no_changes(
        self,
        new_test_runner,
        metadata_with_table,
    ):
        conftest.metadata_with_multicolumn_coalesce_fulltext_search_index(
            metadata_with_table)
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)
        assert r.compute_changes() == []

    def test_multi_col_full_text_index_method_change_uses_full_text_ops(
        self,
        new_test_runner,
        metadata_with_multicolumn_fulltext_search,
    ):
        r = new_test_runner(metadata_with_multicolumn_fulltext_search)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_multicolumn_fulltext_search)

        index = next(
            index for index in r.get_metadata().tables['accounts'].indexes
            if index.name == 'accounts_full_text_idx'
        )
        index.info['postgresql_using'] = 'gist'

        r2 = new_test_runner(r.get_metadata(), r)
        diff = r2.compute_changes()
        assert len(diff) == 1
        modify_op = diff[0]
        assert isinstance(modify_op, alembicops.ModifyTableOps)
        assert len(modify_op.ops) == 2
        assert isinstance(modify_op.ops[0], ops.DropFullTextIndexOp)
        assert isinstance(modify_op.ops[1], ops.CreateFullTextIndexOp)
        expected_message = (
            'drop full text index accounts_full_text_idx from accounts\n'
            'add full text index accounts_full_text_idx to accounts'
        )
        assert r2.revision_message(diff) == expected_message

    def test_multi_col_full_text_replaces_plain_index_with_full_text_op(
        self,
        new_test_runner,
        metadata_with_table,
    ):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)
        r.get_connection().execute(sa.text(
            'CREATE INDEX accounts_full_text_idx '
            'ON accounts (first_name, last_name)'
        ))

        conftest.metadata_with_multicolumn_fulltext_search_index(
            metadata_with_table)
        r2 = new_test_runner(metadata_with_table, r)
        diff = r2.compute_changes()
        assert len(diff) == 1
        modify_op = diff[0]
        assert isinstance(modify_op, alembicops.ModifyTableOps)
        assert len(modify_op.ops) == 2
        assert isinstance(modify_op.ops[0], alembicops.DropIndexOp)
        assert isinstance(modify_op.ops[1], ops.CreateFullTextIndexOp)

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_multi_col_full_text_index_added_and_removed(self, new_test_runner, metadata_with_table):
        testingutils.make_changes_and_restore(
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_multicolumn_fulltext_search_index,
            "add full text index accounts_full_text_idx to accounts",
            "drop full text index accounts_full_text_idx from accounts",
            # skip validation because of complications with idx
            validate_schema=False
        )

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_multi_col_full_text_index_added_and_removed_gist(self, new_test_runner, metadata_with_table):
        testingutils.make_changes_and_restore(
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_multicolumn_fulltext_search_index_gist,
            "add full text index accounts_full_text_idx to accounts",
            "drop full text index accounts_full_text_idx from accounts",
            # skip validation because of complications with idx
            validate_schema=False
        )

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_multi_col_full_text_index_added_and_removed_btree(self, new_test_runner, metadata_with_table):
        testingutils.make_changes_and_restore(
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_multicolumn_fulltext_search_index_btree,
            "add full text index accounts_full_text_idx to accounts",
            "drop full text index accounts_full_text_idx from accounts",
            # skip validation because of complications with idx
            validate_schema=False
        )

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_full_text_index_with_generated_column(self, new_test_runner, metadata_with_table):
        testingutils.make_changes_and_restore(
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_generated_col_fulltext_search_index,
            "add column full_name to table accounts\nadd index accounts_full_text_idx to accounts",
            "drop index accounts_full_text_idx from accounts\ndrop column full_name from table accounts",
            # skip validation because of complications with idx
            validate_schema=False
        )

    @ pytest.mark.usefixtures("metadata_with_table")
    @ pytest.mark.parametrize(
        'metadata_func, metadata_func_extra_col',
        [
            (conftest.metadata_with_generated_col_fulltext_search_index_gist,
             conftest.metadata_with_generated_col_extra_col_fulltext_search_index_gist),
            (conftest.metadata_with_generated_col_fulltext_search_index,
             conftest.metadata_with_generated_col_extra_col_fulltext_search_index)
        ]
    )
    def test_full_text_index_with_generated_column_and_col_added(self, new_test_runner, metadata_with_table, metadata_func, metadata_func_extra_col):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        r2 = testingutils.recreate_with_new_metadata(
            r, new_test_runner, metadata_with_table, metadata_func)

        r2.run()

        testingutils.assert_num_files(r2, 2)
        testingutils.assert_num_tables(r2, 2, ['accounts', 'alembic_version'])

        r3 = testingutils.recreate_with_new_metadata(
            r2,
            new_test_runner,
            metadata_with_table,
            metadata_func_extra_col
        )

        message = r3.revision_message()
        assert message == 'drop index accounts_full_text_idx from accounts\ndrop column full_name from table accounts\nadd column full_name to table accounts\nadd index accounts_full_text_idx to accounts'
        # readding index again missing

        r3.run()

        testingutils.assert_num_files(r3, 3)
        testingutils.assert_num_tables(r3, 2, ['accounts', 'alembic_version'])

        # run again, no changes
        r3.run()

        testingutils.assert_num_files(r3, 3)
        testingutils.assert_num_tables(r3, 2, ['accounts', 'alembic_version'])

        # back to 2 columns. same thing
        r4 = testingutils.recreate_with_new_metadata(
            r3,
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_generated_col_fulltext_search_index
        )

        message = r4.revision_message()
        assert message == 'drop index accounts_full_text_idx from accounts\ndrop column full_name from table accounts\nadd column full_name to table accounts\nadd index accounts_full_text_idx to accounts'

        r4.run()

        testingutils.assert_num_files(r4, 4)
        testingutils.assert_num_tables(r4, 2, ['accounts', 'alembic_version'])

        # run again, no changes
        r4.run()

        testingutils.assert_num_files(r4, 4)
        testingutils.assert_num_tables(r4, 2, ['accounts', 'alembic_version'])

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_full_text_index_with_generated_column_gist(self, new_test_runner, metadata_with_table):
        testingutils.make_changes_and_restore(
            new_test_runner,
            metadata_with_table,
            conftest.metadata_with_generated_col_fulltext_search_index_gist,
            "add column full_name to table accounts\nadd index accounts_full_text_idx to accounts",
            "drop index accounts_full_text_idx from accounts\ndrop column full_name from table accounts",
            # skip validation because of complications with idx
            validate_schema=False
        )

    @ pytest.mark.usefixtures("metadata_with_table")
    def test_custom_sql(self, new_test_runner, metadata_with_table):
        r = new_test_runner(metadata_with_table)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_table)

        assert testingutils.get_enums(r) == []

        r2 = new_test_runner(metadata_with_table, r)
        # new change
        
        testingutils.create_custom_revision(
            r2,
            "custom change", 
            2,
            """op.execute_sql("CREATE TYPE rainbow as ENUM ('red', 'orange', 'yellow', 'green', 'blue', 'indigo', 'violet')")""",
            """op.execute_sql("DROP TYPE rainbow")""",
        )

        #  upgrade and downgrade and re-upgrade and confirm enums change as expected
        r2.upgrade()

        assert testingutils.get_enums(r2) == ["rainbow"]

        r2.downgrade("-1", False)

        assert testingutils.get_enums(r2) == []

        r2.upgrade()

        assert testingutils.get_enums(r2) == ["rainbow"]

        testingutils.assert_num_files(r2, 2)

        # run codegen one more time and no files change
        r2.run()

        testingutils.assert_num_files(r2, 2)


    @pytest.mark.usefixtures("metadata_with_bytea_column_fixture")
    def test_bytea_column(self, new_test_runner, metadata_with_bytea_column_fixture):
        r = new_test_runner(metadata_with_bytea_column_fixture)
        testingutils.run_and_validate_with_standard_metadata_tables(
            r, metadata_with_bytea_column_fixture, ['tbl'])

    def test_create_db_extension_and_noop_when_installed(self, new_test_runner):
        metadata = _db_extension_metadata(name="pgcrypto")
        r = new_test_runner(metadata)

        diff = r.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], ops.CreateExtensionOp)
        assert r.revision_message() == "add db extension pgcrypto"

        r.run()

        row = r.get_connection().execute(
            sa.text("SELECT extname FROM pg_extension WHERE extname = 'pgcrypto'")
        ).first()
        assert row is not None

        r2 = new_test_runner(metadata, r)
        assert r2.compute_changes() == []

    def test_schema_sql_with_preinstalled_extensions(self, new_test_runner, tmp_path):
        metadata = _db_extension_metadata(name="Hstore", install_schema="addons", version="1.8")
        metadata.info["db_extensions"]["public"].append({"name": "plpgsql", "provisioned_by": "external"})
        sa.Table("settings", metadata, sa.Column("attrs", schema_item.CustomSQLAlchemyType("addons.hstore")))
        r = new_test_runner(metadata)
        path = tmp_path / "schema.sql"

        # The default comparison database has no hstore. The alternate one
        # has an older version and a table owned by the extension.
        r.all_sql(file=path)
        clean_sql = path.read_text()
        r.connection.exec_driver_sql("CREATE EXTENSION hstore VERSION '1.4'")
        r.connection.exec_driver_sql("CREATE TABLE extension_catalog (id int)")
        r.connection.exec_driver_sql("ALTER EXTENSION hstore ADD TABLE extension_catalog")
        r.connection.commit()
        baseline = r.engine.url.database
        r.all_sql(file=path, database=baseline)
        assert path.read_text() == clean_sql
        assert "('hstore', '1.8', 'addons')" in clean_sql
        assert "plpgsql" not in clean_sql
        assert "extension_catalog" not in clean_sql

        # Removing membership makes the same table fail the application-table guard.
        r.connection.exec_driver_sql("ALTER EXTENSION hstore DROP TABLE extension_catalog")
        r.connection.commit()
        with pytest.raises(Exception, match="cannot have any tables in database"):
            r.all_sql(file=path, database=baseline)

        for preinstalled in (False, True):
            target = new_test_runner(metadata, new_database=True)
            target.connection.exec_driver_sql("CREATE SCHEMA addons")
            if preinstalled:
                target.connection.exec_driver_sql("CREATE EXTENSION hstore WITH SCHEMA addons VERSION '1.8'")
            target.connection.exec_driver_sql(clean_sql)
            assert target.compute_changes() == []

    @pytest.mark.parametrize("version,schema", [("1.4", "addons"), ("1.8", "public")])
    def test_schema_sql_rejects_preinstalled_extension_mismatches(self, new_test_runner, tmp_path, version, schema):
        r = new_test_runner(_db_extension_metadata(name="hstore", install_schema="addons", version="1.8"))
        path = tmp_path / "schema.sql"
        r.all_sql(file=path)
        r.connection.exec_driver_sql("CREATE SCHEMA addons")
        r.connection.exec_driver_sql(f"CREATE EXTENSION hstore WITH SCHEMA {schema} VERSION '{version}'")
        r.connection.commit()
        with pytest.raises(sa.exc.DBAPIError, match='schema.sql requires db extension "hstore"'):
            r.connection.exec_driver_sql(path.read_text())
        r.connection.rollback()
        assert r.connection.exec_driver_sql("""
            SELECT extversion, extnamespace::regnamespace::text
            FROM pg_extension WHERE extname = 'hstore'
        """).one() == (version, schema)
        assert "ALTER EXTENSION" not in path.read_text()

    def test_schema_sql_checks_fresh_extension_install_schema(self, new_test_runner, tmp_path):
        metadata = _db_extension_metadata(name="hstore")
        r = new_test_runner(metadata)
        # PostgreSQL silently truncates the SCHEMA identifier in CREATE EXTENSION.
        # With no other extensions, nothing forces a dependency retry.
        limit = int(r.connection.exec_driver_sql("SHOW max_identifier_length").scalar_one())
        schema = "a" * limit
        r.connection.execute(sa.schema.CreateSchema(schema))
        r.connection.commit()
        path = tmp_path / "schema.sql"
        extension = metadata.info["db_extensions"]["public"][0]
        extension["install_schema"] = schema + "x"
        r.all_sql(file=path)
        with pytest.raises(sa.exc.DBAPIError, match='schema.sql requires db extension "hstore"'):
            r.connection.exec_driver_sql(path.read_text())
        r.connection.rollback()

        extension["install_schema"] = schema
        r.all_sql(file=path)
        r.connection.exec_driver_sql(path.read_text())
        assert r.compute_changes() == []

    def test_schema_sql_preserves_unpinned_preinstalled_version(self, new_test_runner, tmp_path):
        r = new_test_runner(_db_extension_metadata(name="hstore", install_schema="public"))
        path = tmp_path / "schema.sql"
        r.all_sql(file=path)
        r.connection.exec_driver_sql("CREATE EXTENSION hstore VERSION '1.4'")
        r.connection.exec_driver_sql(path.read_text())
        assert r.connection.exec_driver_sql(
            "SELECT extversion FROM pg_extension WHERE extname = 'hstore'"
        ).scalar_one() == "1.4"
        assert r.compute_changes() == []

    def test_schema_sql_quotes_extension_schema_inside_block(self, new_test_runner, tmp_path):
        schema = """addon'$ent$"schema"""
        r = new_test_runner(_db_extension_metadata(name="hstore", install_schema=schema))
        path = tmp_path / "schema.sql"
        r.all_sql(file=path)
        r.connection.execute(sa.schema.CreateSchema(schema))
        r.connection.exec_driver_sql(path.read_text())
        assert r.connection.exec_driver_sql("""
            SELECT nspname FROM pg_extension JOIN pg_namespace ON extnamespace = pg_namespace.oid
            WHERE extname = 'hstore'
        """).scalar_one() == schema

    def test_schema_sql_requires_matching_pin_for_managed_seed_baseline(self, new_test_runner, tmp_path):
        metadata = _db_extension_metadata(name="hstore")
        metadata.info["data"] = {"public": {"lookup": {"pkeys": ["id"], "rows": []}}}
        r = new_test_runner(metadata)
        r.connection.exec_driver_sql("CREATE EXTENSION hstore VERSION '1.4'")
        r.connection.exec_driver_sql("CREATE TABLE lookup (id int PRIMARY KEY)")
        r.connection.exec_driver_sql("ALTER EXTENSION hstore ADD TABLE lookup")
        r.connection.exec_driver_sql("INSERT INTO lookup VALUES (1)")
        r.connection.commit()
        path = tmp_path / "schema.sql"
        for version in (None, "1.8"):
            metadata.info["db_extensions"]["public"][0]["version"] = version
            with pytest.raises(ValueError, match='lookup.*hstore.*1.4'):
                r.all_sql(file=path, database=r.engine.url.database)
            assert not path.exists()
        metadata.info["db_extensions"]["public"][0]["version"] = "1.4"
        r.all_sql(file=path, database=r.engine.url.database)
        assert "DELETE FROM lookup" in path.read_text()

    def test_schema_sql_installs_extension_prerequisites_first(self, new_test_runner, tmp_path):
        # Both extensions ship with PostgreSQL. Declare the dependent first.
        metadata = _db_extension_metadata(name="EarthDistance")
        metadata.info["db_extensions"]["public"].extend([
            {"name": "CUBE", "install_schema": "public"}, {"name": "plpgsql"},
        ])
        r = new_test_runner(metadata)
        path = tmp_path / "schema.sql"
        r.all_sql(file=path)
        # A managed plpgsql must bootstrap the anonymous block itself.
        r.connection.exec_driver_sql("DROP EXTENSION plpgsql")
        r.connection.exec_driver_sql(path.read_text())
        assert r.compute_changes() == []

    @pytest.mark.parametrize("extension,version,error", [
        ("ent_missing_extension", None, 'extension "ent_missing_extension" is not available'),
        ("hstore", "0.0", 'extension "hstore" version "0.0"'),
    ])
    def test_schema_sql_rejects_missing_extension_metadata_without_replacing_output(
        self, new_test_runner, tmp_path, capsys, extension, version, error,
    ):
        r = new_test_runner(_db_extension_metadata(name=extension, version=version))
        path = tmp_path / "schema.sql"
        path.write_text("previous snapshot\n")
        with pytest.raises(ValueError, match=error):
            r.all_sql(file=path)
        assert path.read_text() == "previous snapshot\n"
        with pytest.raises(ValueError, match=error):
            r.all_sql()
        assert capsys.readouterr().out == ""

    @pytest.mark.parametrize("name", ["pg_database", "pg_class"])
    def test_schema_sql_does_not_reconcile_system_catalog_seeds(self, new_test_runner, tmp_path, name):
        metadata = sa.MetaData()
        sa.Table(name, metadata, sa.Column("oid", sa.Integer, primary_key=True), schema="app")
        metadata.info["data"] = {"public": {name: {"pkeys": ["oid"], "rows": []}}}
        r = new_test_runner(metadata)
        r.connection.exec_driver_sql("CREATE SCHEMA app")
        r.connection.commit()
        # Planning may read catalog metadata, but must never reconcile its rows.
        # Keep the entire comparison connection read-only, including a failing test.
        r.args = {**r.args, "engine": r.engine.url.update_query_dict({
            "options": "-csearch_path=public,app -cdefault_transaction_read_only=on",
        })}
        path = tmp_path / "schema.sql"
        r.all_sql(file=path, database=r.engine.url.database)
        sql = path.read_text()
        assert f"CREATE TABLE app.{name}" in sql
        assert f"DELETE FROM {name}" not in sql
        assert f"UPDATE {name}" not in sql

    def test_schema_sql_does_not_reconcile_temporary_seed_tables(self, new_test_runner, tmp_path):
        metadata = sa.MetaData()
        sa.Table("lookup", metadata, sa.Column("id", sa.Integer, primary_key=True), schema="app")
        metadata.info["data"] = {"public": {"lookup": {"pkeys": ["id"], "rows": []}}}
        r = new_test_runner(metadata)

        def temporary_table(connection):
            # all_sql opens its own connection; give that comparison connection
            # a temporary table which ordinary reflection deliberately ignores.
            connection.exec_driver_sql("CREATE TEMP TABLE lookup (id int PRIMARY KEY)")
            connection.exec_driver_sql("INSERT INTO lookup VALUES (1)")
            connection.commit()

        sa.event.listen(sa.engine.Engine, "engine_connect", temporary_table)
        try:
            path = tmp_path / "schema.sql"
            r.all_sql(file=path)
        finally:
            sa.event.remove(sa.engine.Engine, "engine_connect", temporary_table)
        assert "DELETE FROM lookup" not in path.read_text()

    def test_schema_sql_extension_spelling_in_turkish_locale(self, new_test_runner, tmp_path):
        r = new_test_runner(_db_extension_metadata(name="CITEXT"))
        if r.engine.dialect.server_version_info < (15,) or not r.connection.exec_driver_sql(
            "SELECT EXISTS (SELECT FROM pg_collation WHERE collprovider = 'i')"
        ).scalar_one():
            pytest.skip("per-database ICU locales require PostgreSQL 15+ with ICU")

        database = conftest.randomDB()
        path = tmp_path / "schema.sql"
        with r.engine.connect().execution_options(isolation_level="AUTOCOMMIT") as admin:
            admin.exec_driver_sql(f"CREATE DATABASE {database} TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'tr'")
            baseline = sa.create_engine(r.engine.url.set(database=database))
            try:
                r.all_sql(file=path, database=database)
                clean = path.read_text()
                with baseline.begin() as conn:
                    assert conn.exec_driver_sql("SELECT lower('CITEXT')").scalar_one() == "cıtext"
                    conn.exec_driver_sql("CREATE EXTENSION citext")
                r.all_sql(file=path, database=database)
                assert path.read_text() == clean
                assert "('citext', NULL, NULL)" in clean
                r.connection.exec_driver_sql(clean)
                assert r.compute_changes() == []
            finally:
                baseline.dispose()
                admin.exec_driver_sql(f"DROP DATABASE {database}")

    @pytest.mark.parametrize("extension,install_schema,member_schema", [
        ("hstore", None, "public"),
        ("hstore", None, "addons"),
        ("hstore", "addons", "public"),
        ("pgcrypto", None, "addons"),
    ])
    def test_schema_sql_ignores_incidental_extension_members(
        self, new_test_runner, tmp_path, extension, install_schema, member_schema,
    ):
        metadata = _db_extension_metadata(name=extension, install_schema=install_schema)
        sa.Table("lookup", metadata, sa.Column("id", sa.Integer, primary_key=True),
                 schema=None if member_schema == "public" else member_schema)
        if member_schema == "public":
            metadata.info["data"] = {"public": {"lookup": {
                "pkeys": ["id"], "rows": [{"id": 1}],
            }}}
        r = new_test_runner(metadata)
        path = tmp_path / "schema.sql"
        r.all_sql(file=path)
        clean_sql = path.read_text()

        r.connection.exec_driver_sql("CREATE SCHEMA addons")
        r.connection.exec_driver_sql("CREATE EXTENSION hstore")
        r.connection.exec_driver_sql(f"CREATE TABLE {member_schema}.lookup (id int PRIMARY KEY)")
        r.connection.exec_driver_sql(f"INSERT INTO {member_schema}.lookup VALUES (99)")
        r.connection.exec_driver_sql(f"ALTER EXTENSION hstore ADD TABLE {member_schema}.lookup")
        r.connection.commit()

        r.all_sql(file=path, database=r.engine.url.database)
        assert path.read_text() == clean_sql

        # Installing hstore on a fresh target does not recreate manually attached
        # members, even when its install schema changes or it is undeclared.
        target = new_test_runner(metadata, new_database=True)
        target.connection.exec_driver_sql("CREATE SCHEMA addons")
        target.connection.exec_driver_sql(clean_sql)
        assert sa.inspect(target.connection).has_table("lookup", schema=member_schema)
        if member_schema == "public":
            assert target.connection.exec_driver_sql("SELECT id FROM lookup").scalars().all() == [1]

    @pytest.mark.parametrize("dev_schema", [False, True])
    def test_schema_sql_seeds_qualified_tables(self, new_test_runner, tmp_path, dev_schema):
        metadata = _db_extension_metadata(name="hstore", install_schema="public")
        sa.Table("lookup", metadata, sa.Column("id", sa.Integer, primary_key=True), schema="app")
        metadata.info["data"] = {"public": {"lookup": {
            "pkeys": ["id"], "rows": [{"id": 1}],
        }}}
        args = {"db_schema": "app", "db_schema_include_public": False} if dev_schema else None
        r = new_test_runner(metadata, args_override=args)
        if not dev_schema:
            # The comparison connection must use the same multi-schema path.
            r.args = {**r.args, "engine": r.engine.url.update_query_dict({
                "options": "-csearch_path=public,app",
            })}
        path = tmp_path / "schema.sql"
        r.all_sql(file=path)
        clean_sql = path.read_text()

        r.connection.exec_driver_sql("CREATE SCHEMA IF NOT EXISTS app")
        r.connection.exec_driver_sql("CREATE EXTENSION hstore WITH SCHEMA public")
        r.connection.exec_driver_sql("CREATE TABLE app.lookup (id int PRIMARY KEY)")
        r.connection.exec_driver_sql("INSERT INTO app.lookup VALUES (1)")
        r.connection.exec_driver_sql("ALTER EXTENSION hstore ADD TABLE app.lookup")
        r.connection.commit()
        r.all_sql(file=path, database=r.engine.url.database)
        populated_sql = path.read_text()

        target = new_test_runner(metadata, new_database=True, args_override=args)
        target.connection.exec_driver_sql("CREATE SCHEMA IF NOT EXISTS app")
        if not dev_schema:
            target.connection.exec_driver_sql("SET search_path TO public, app")
        target.connection.exec_driver_sql(populated_sql)
        assert target.connection.exec_driver_sql("SELECT id FROM app.lookup").scalars().all() == [1]
        assert populated_sql == clean_sql

    @pytest.mark.parametrize("incidental_member", [False, True])
    @pytest.mark.parametrize("search_path,created_schema,external_schema,reconcile", [
        ("public,addons", "addons", "public", True),
        ("addons,public", "public", "addons", True),
        ("public,addons", "other", "addons", True),
        ("addons,public", "addons", "public", False),
        ("public,addons", None, "addons", False),
    ])
    def test_schema_sql_resolves_seed_table_through_search_path(
        self, new_test_runner, tmp_path, search_path, created_schema,
        external_schema, reconcile, incidental_member,
    ):
        metadata = _db_extension_metadata(name="hstore", provisioned_by="external", install_schema="public")
        sa.Table("lookup", metadata, sa.Column("id", sa.Integer, primary_key=True),
                 sa.Column("label", sa.Text), schema=created_schema)
        metadata.info["data"] = {"public": {"lookup": {
            "pkeys": ["id"],
            "rows": [{"id": 1, "label": "updated"}, {"id": 3, "label": "new"}],
        }}}
        r = new_test_runner(metadata)
        r.args = {**r.args, "engine": r.engine.url.update_query_dict({
            "options": f"-csearch_path={search_path}",
        })}
        target = new_test_runner(metadata, new_database=True)
        for provisioned in (r, target):
            provisioned.connection.exec_driver_sql("CREATE SCHEMA addons")
            provisioned.connection.exec_driver_sql("CREATE SCHEMA other")
            provisioned.connection.exec_driver_sql("CREATE EXTENSION hstore WITH SCHEMA public")
            provisioned.connection.exec_driver_sql(
                f"CREATE TABLE {external_schema}.lookup (id int PRIMARY KEY, label text)")
            provisioned.connection.exec_driver_sql(
                f"INSERT INTO {external_schema}.lookup VALUES (1, 'old'), (2, 'remove')")
            provisioned.connection.exec_driver_sql(
                f"ALTER EXTENSION hstore ADD TABLE {external_schema}.lookup")
            provisioned.connection.commit()

        planned_schema = created_schema or search_path.split(",")[0]
        if incidental_member:
            # Only the comparison database contains this incidental member.
            # It does not become part of a fresh extension installation.
            r.connection.exec_driver_sql(
                f"CREATE TABLE {planned_schema}.lookup (id int PRIMARY KEY, label text)")
            r.connection.exec_driver_sql(
                f"INSERT INTO {planned_schema}.lookup VALUES (1, 'updated'), (3, 'new')")
            r.connection.exec_driver_sql(f"ALTER EXTENSION hstore ADD TABLE {planned_schema}.lookup")
            r.connection.commit()

        path = tmp_path / "schema.sql"
        r.all_sql(file=path, database=r.engine.url.database)
        target.connection.exec_driver_sql(f"SET search_path TO {search_path}")
        target.connection.exec_driver_sql(path.read_text())
        desired = [(1, "updated"), (3, "new")]
        assert target.connection.exec_driver_sql(
            f"SELECT id, label FROM {external_schema}.lookup ORDER BY id"
        ).all() == (desired if reconcile else [(1, "old"), (2, "remove")])
        assert target.connection.exec_driver_sql(
            f"SELECT id, label FROM {planned_schema}.lookup ORDER BY id"
        ).all() == ([] if reconcile else desired)

    @pytest.mark.parametrize("seed_rows", [[], [{"srid": 3, "auth_name": "new"}]])
    def test_schema_sql_preserves_rows_behind_seed_view(self, new_test_runner, tmp_path, seed_rows):
        metadata = _db_extension_metadata(name="hstore", provisioned_by="external", install_schema="gis")
        # Model an externally provisioned PostGIS table exposed through a writable
        # view, using stock Postgres so preservation is covered in normal CI.
        sa.Table("spatial_ref_sys", metadata,
                 sa.Column("srid", sa.Integer, primary_key=True), sa.Column("auth_name", sa.Text))
        metadata.info["data"] = {"public": {"spatial_ref_sys": {
            "pkeys": ["srid"], "rows": seed_rows,
        }}}
        r = new_test_runner(metadata)
        target = new_test_runner(metadata, new_database=True)
        for provisioned in (r, target):
            provisioned.connection.exec_driver_sql("CREATE SCHEMA gis")
            provisioned.connection.exec_driver_sql("CREATE EXTENSION hstore WITH SCHEMA gis")
            provisioned.connection.exec_driver_sql(
                "CREATE TABLE gis.spatial_ref_sys (srid int PRIMARY KEY, auth_name text)")
            provisioned.connection.exec_driver_sql(
                "INSERT INTO gis.spatial_ref_sys VALUES (1, 'keep'), (2, 'also keep')")
            provisioned.connection.exec_driver_sql("ALTER EXTENSION hstore ADD TABLE gis.spatial_ref_sys")
            provisioned.connection.exec_driver_sql(
                "CREATE VIEW public.spatial_ref_sys AS SELECT * FROM gis.spatial_ref_sys")
            provisioned.connection.commit()

        path = tmp_path / "schema.sql"
        r.all_sql(file=path, database=r.engine.url.database)
        target.connection.exec_driver_sql(path.read_text())
        assert target.connection.exec_driver_sql(
            "SELECT srid, auth_name FROM gis.spatial_ref_sys ORDER BY srid"
        ).all() == [(1, "keep"), (2, "also keep")] + [
            (row["srid"], row["auth_name"]) for row in seed_rows
        ]

    @pytest.mark.parametrize("extension_member", [False, True])
    def test_schema_sql_reconciles_externally_provisioned_seed_rows(self, new_test_runner, tmp_path, extension_member):
        metadata = _db_extension_metadata(name="hstore", provisioned_by="external")
        # spatial_ref_sys is excluded from Ent's table DDL. Model its external
        # provisioning with a small table so this regression runs on stock Postgres.
        sa.Table("spatial_ref_sys", metadata,
                 sa.Column("srid", sa.Integer, primary_key=True), sa.Column("auth_name", sa.Text))
        metadata.info["data"] = {"public": {"spatial_ref_sys": {
            "pkeys": ["srid"],
            "rows": [{"srid": 1, "auth_name": "updated"}, {"srid": 3, "auth_name": "new"}],
        }}}
        r = new_test_runner(metadata)
        target = new_test_runner(metadata, new_database=True)
        for provisioned in (r, target):
            provisioned.connection.exec_driver_sql("CREATE EXTENSION hstore")
            provisioned.connection.exec_driver_sql(
                "CREATE TABLE spatial_ref_sys (srid int PRIMARY KEY, auth_name text)")
            provisioned.connection.exec_driver_sql(
                "INSERT INTO spatial_ref_sys VALUES (1, 'old'), (2, 'remove')")
            if extension_member:
                provisioned.connection.exec_driver_sql("ALTER EXTENSION hstore ADD TABLE spatial_ref_sys")
            provisioned.connection.commit()

        path = tmp_path / "schema.sql"
        r.all_sql(file=path, database=r.engine.url.database)
        sql = path.read_text()
        assert "CREATE TABLE spatial_ref_sys" not in sql
        target.connection.exec_driver_sql(sql)
        assert target.connection.exec_driver_sql(
            "SELECT srid, auth_name FROM spatial_ref_sys ORDER BY srid"
        ).all() == [(1, "updated"), (3, "new")]
        assert target.compute_changes() == []

    def test_external_db_extension_requires_installed_extension(
        self, new_test_runner
    ):
        metadata = _db_extension_metadata(name="pgcrypto", provisioned_by="external")
        r = new_test_runner(metadata)

        with pytest.raises(
            ValueError,
            match='required externally provisioned db extension "pgcrypto" is not installed',
        ):
            r.compute_changes()
        with pytest.raises(ValueError, match="externally provisioned db extension"):
            r.all_sql(database=r.engine.url.database)

    def test_db_extension_version_mismatch_creates_update_op(
        self, new_test_runner, empty_metadata
    ):
        setup_runner = new_test_runner(empty_metadata)
        setup_runner.get_connection().execute(
            sa.text('CREATE EXTENSION IF NOT EXISTS "pgcrypto"')
        )
        setup_runner.get_connection().commit()
        current_version = setup_runner.get_connection().execute(
            sa.text("SELECT extversion FROM pg_extension WHERE extname = 'pgcrypto'")
        ).scalar()

        metadata = _db_extension_metadata(name="pgcrypto", version="0.0")
        r = new_test_runner(metadata, setup_runner)
        diff = r.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], ops.UpdateExtensionOp)
        assert diff[0].from_version == current_version
        assert diff[0].to_version == "0.0"

    def test_db_extension_schema_mismatch_creates_set_schema_op(
        self, new_test_runner, empty_metadata
    ):
        setup_runner = new_test_runner(empty_metadata)
        setup_runner.get_connection().execute(
            sa.text('CREATE EXTENSION IF NOT EXISTS "hstore"')
        )
        setup_runner.get_connection().commit()

        metadata = _db_extension_metadata(
            name="hstore",
            install_schema="extensions",
        )
        r = new_test_runner(metadata, setup_runner)
        diff = r.compute_changes()
        assert len(diff) == 1
        assert isinstance(diff[0], ops.SetExtensionSchemaOp)
        assert diff[0].from_schema == "public"
        assert diff[0].to_schema == "extensions"


class TestSqliteRunner(BaseTestRunner):
    @pytest.mark.usefixtures("metadata_with_one_edge")
    def test_all_sql_adds_edges_after_assoc_edge_config_table(
        self, new_test_runner, metadata_with_one_edge
    ):
        r = new_test_runner(metadata_with_one_edge)
        file = os.path.join(r.get_schema_path(), "schema.sql")

        r.all_sql(file=file)

        with open(file) as f:
            sql = f.read()

        assert sql.endswith("\n")
        assert not sql.endswith("\n\n")
        assert all(line == line.rstrip() for line in sql.splitlines())

        create_idx = sql.index("CREATE TABLE assoc_edge_config")
        insert_idx = sql.index("INSERT INTO assoc_edge_config")
        assert create_idx < insert_idx

        verify_engine = sa.create_engine(
            "sqlite:///%s" % os.path.join(r.get_schema_path(), "verify.db")
        )
        with verify_engine.begin() as conn:
            raw_conn = conn.connection.driver_connection
            raw_conn.executescript(sql)
            row_count = conn.execute(
                sa.text("SELECT COUNT(*) FROM assoc_edge_config")
            ).scalar()
        verify_engine.dispose()
        assert row_count == 1

    def test_db_extensions_error_on_sqlite(self, new_test_runner):
        metadata = _db_extension_metadata(name="pgcrypto")
        r = new_test_runner(metadata)
        with pytest.raises(
            ValueError, match="db extensions are only supported for postgres"
        ):
            r.compute_changes()
