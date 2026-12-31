import os
import shutil
import tempfile
from pathlib import Path

from alembic.config import Config
from alembic import command
from alembic.script import ScriptDirectory

from . import config, runner


class RevisionPublicationError(RuntimeError):
    """The database committed but the new deletion revision is still staged."""


class Command(object):

    def __init__(self, connection, schema_path, *, has_shared_revisions=False):
        alembic_cfg = Config()
        self.branch = config.dev_schema()
        self.has_shared_revisions = has_shared_revisions

        # script location is where we're running this from so keep that local
        alembic_cfg.set_main_option(
            "script_location", os.path.dirname(__file__))
        # print("env.py location", os.path.dirname(__file__))

        alembic_cfg.set_main_option(
            "version_locations", os.path.join(schema_path, "versions"))
        alembic_cfg.set_main_option("path_separator", "os")

        # should probably make some of these configurable eventually
        alembic_cfg.set_main_option(
            "file_template", "%%(rev)s_%%(year)d%%(month)d%%(day)d%%(hour)d%%(minute)d%%(second)d_%%(slug)s")
        alembic_cfg.set_main_option("truncate_slug_length", "40")
        alembic_cfg.set_main_option("timezone", "utc")  # use utc timezone.
        alembic_cfg.set_section_option(
            "alembic:exclude", "tables", runner.Runner.exclude_tables())

        # for default formatting
        alembic_cfg.set_section_option('post_write_hooks', 'hooks', 'ruff')
        alembic_cfg.set_section_option(
            'post_write_hooks', 'ruff.type', 'exec')
        alembic_cfg.set_section_option(
            'post_write_hooks', 'ruff.executable', 'ruff')
        alembic_cfg.set_section_option(
            'post_write_hooks', 'ruff.options', '--fix REVISION_SCRIPT_FILENAME --silent')

        self.alembic_cfg = alembic_cfg

        # pass connection instead of re-creating it and using a sqlalchemy_url file
        # Alembic may close/reopen or alter transaction state when reusing a Connection;
        # pass the Engine instead to avoid hanging on closed connections when env.py connects.
        try:
            alembic_cfg.attributes['engine'] = connection.engine
        except Exception:
            alembic_cfg.attributes['engine'] = None

    # Returns the current revision of the database. Same as calling `alembic current`
    def current(self):
        command.current(self.alembic_cfg, verbose=True)

    # Simulates running the `alembic revision -m` command
    def revision(self, message, autogenerate=True, revision=None, *, verify=None, version_path=None):
        heads = self.get_heads()
        head = 'head'
        if len(heads) > 1:
            head = heads

        return command.revision(self.alembic_cfg, message,
                                autogenerate=autogenerate, head=head, rev_id=revision,
                                process_revision_directives=verify, version_path=version_path)

    def apply_deletion(self, message, expected, verify):
        # Normal codegen upgrades every revision in versions/ before comparing
        # sources. Even a killed process must never queue an uncommitted drop.
        cfg = self.alembic_cfg
        versions = cfg.get_main_option("version_locations")
        assert versions is not None
        # A database restored from standalone SQL can have no versions/ yet.
        # Check the actual destination before starting any destructive work.
        destination = Path(versions)
        destination.mkdir(parents=True, exist_ok=True)
        recovery = destination.parent / ".ent"
        recovery.mkdir(exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=destination) as probe:
            if os.fstat(probe.fileno()).st_dev != recovery.stat().st_dev:
                raise ValueError(f"cannot move a revision from {recovery} to {destination} across filesystems")
        pending = tempfile.mkdtemp(prefix="delete-", dir=recovery)
        try:
            cfg.set_main_option("version_locations", os.pathsep.join([versions, pending]))
            script = self.revision(message, verify=verify, version_path=pending)
            cfg.attributes["deletion_plan"] = expected
            self.upgrade(script.revision)
            # Preserve the script for recovery if the commit succeeded but
            # publication failed, including an interruption between the two.
            path = Path(script.path)
            try:
                path.rename(destination / path.name)
            except OSError as exc:
                raise RevisionPublicationError(
                    f"database migration succeeded. Recover revision {script.revision} from {path} "
                    f"into {destination}: {exc}"
                ) from exc
        finally:
            cfg.attributes.pop("deletion_plan", None)
            cfg.set_main_option("version_locations", versions)
        shutil.rmtree(pending, ignore_errors=True)

    def get_script_directory(self) -> ScriptDirectory:
        return ScriptDirectory.from_config(self.alembic_cfg)
        
    def get_heads(self):
        return self.get_script_directory().get_heads()

    def get_revisions(self, revs):
        return self.get_script_directory().get_revisions(revs)

    # Simulates running the `alembic upgrade` command

    def upgrade(self, revision='head', sql=False, *, file=None):
        if revision == 'head':
            # check for current heads
            # if more than one, update to heads
            # and then also create merge script
            heads = self.get_heads()

            if len(heads) > 1:
                # need to change to upgrade to heads and then merge and upgrade that to head
                revision = 'heads'

        self.alembic_cfg.attributes["sql_output_file"] = file
        command.upgrade(self.alembic_cfg, revision, sql)

    # Simulates running the `alembic downgrade` command

    def downgrade(self, revision='', delete_files=True):
        # A branch owns its version rows, never the shared revision files.
        if self.branch or self.has_shared_revisions:
            delete_files = False
        paths = [rev.path for rev in self.downgrade_revisions(revision)] if delete_files else []
        command.downgrade(self.alembic_cfg, revision)

        # Delete only the exact files Alembic resolved, never prefix matches.
        for path in paths:
            os.remove(path)

    def downgrade_revisions(self, revision):
        script = self.get_script_directory()
        return list(script.revision_map.iterate_revisions(
            script.get_heads(), revision, select_for_downgrade=True,
        ))

    def get_history(self):
        return list(self.get_script_directory().walk_revisions())

    # Simulates running the `alembic history` command
    def history(self, verbose=False, last=None, rev_range=None):
        if rev_range is not None and last is not None:
            raise ValueError(
                "cannot pass both last and rev_range. please pick one")
        if last is not None:
            revs = list(self.get_script_directory().revision_map.iterate_revisions(
                self.get_heads(), f"-{int(last)}", select_for_downgrade=True
            ))
            rev_range = f"{revs[-1].revision}:current"

        command.history(self.alembic_cfg,
                        indicate_current=True, verbose=verbose, rev_range=rev_range)

    # Simulates running the `alembic current` command
    def current(self):
        command.current(self.alembic_cfg)

    # Simulates running the `alembic show` command
    def show(self, revision):
        command.show(self.alembic_cfg, revision)

    # Simulates running the `alembic heads` command
    def heads(self):
        command.heads(self.alembic_cfg, verbose=True)

    # Simulates running the `alembic branches` command
    def branches(self):
        command.branches(self.alembic_cfg, verbose=True)

    # Simulates running the `alembic stamp` command
    def stamp(self, revision):
        # TODO probably want purge=True here but need to play with stamp more to understand
        # it's annoying to stamp a revision and run into:
        # alembic.util.exc.CommandError: Can't locate revision identified by '35e0c71dcabc'
        command.stamp(self.alembic_cfg, revision)

    # Simulates running the `alembic edit` command
    # this should probably not be exposed at the moment?
    def edit(self, revision):
        if self.branch:
            raise ValueError("editing migration history requires database scope. Disable dev schemas first")
        command.edit(self.alembic_cfg, revision)

    def merge(self, revisions, message=None):
        command.merge(self.alembic_cfg, revisions, message=message)
