import json
import os
import sys
import traceback
import argparse
import warnings
import alembic
from contextlib import nullcontext, redirect_stdout
from runpy import run_path

import sqlalchemy

# if env variable is set, manipulate the path to put local
# current directory over possibly installed auto_schema so that we
# see local changes
if os.getenv('LOCAL_AUTO_SCHEMA') == 'true':
    sys.path.insert(0, os.getcwd())


# run from auto_schema root. conflicts with pip-installed auto_schema when that exists so can't have
# that installed when runnning this...
from auto_schema.command import RevisionPublicationError
from auto_schema.runner import Runner

parser = argparse.ArgumentParser(
    description="generate the db schema for an ent", prog='auto_schema')
required = parser.add_argument_group('required arguments')
required.add_argument(
    '-s', '--schema', help='path to the folder the generated schema file is in', required=True)
required.add_argument(
    '-e', '--engine', help='URL to connect to the database', required=True)
parser.add_argument(
    '--db_schema',
    help='postgres schema to use for dev branch schemas (optional)',
)
parser.add_argument(
    '--db_schema_include_public',
    help='accepted for compatibility. public fallback applies only at runtime',
)
parser.add_argument('-f', '--fix_edges', help='fix edges in schema into db')
parser.add_argument('-u', '--upgrade', help='upgrade')
# Only the automatic upgrade at the start of codegen precedes schema.py generation.
parser.add_argument('--codegen_shared_revisions', help=argparse.SUPPRESS)
# Both operations use the project's real version history. Only the metadata
# being compared is read from the staged project.
parser.add_argument('--deletion_metadata', help=argparse.SUPPRESS)
parser.add_argument('--apply_deletion', type=json.loads, help=argparse.SUPPRESS)
# this is getting bad and needs to be changed soon to something that's more extensible and makes more sense
parser.add_argument('-d', '--downgrade', help='downgrade')
# only applies when downgrading, default is deleting file since it's auto created by schema
parser.add_argument('--keep_schema_files', action='store_true')
parser.add_argument('--history', help='alembic history',
                    action='store_true')
parser.add_argument('--revision', help='alembic revision',
                    action='store_true')
parser.add_argument('--current', help='alembic current', action='store_true')
parser.add_argument(
    '--verbose', help='alembic history --verbose', action='store_true')
parser.add_argument('--last', help='alembic history --verbose --last N')
parser.add_argument(
    '--rev_range', help='alembic history --rev_range revn:current')
parser.add_argument('--show', help='show revision')
parser.add_argument('--heads', help='alembic heads', action='store_true')
parser.add_argument('--branches', help='alembic branches', action='store_true')
parser.add_argument('--stamp', help='alembic stamp')
parser.add_argument('--edit', help='alembic edit')
parser.add_argument('--merge', help='alembic merge')
parser.add_argument(
    '--message', help='message if alembic merge is called or alembic revision or squash_all')
parser.add_argument('--squash', help='squash the last N changes into one or squash all changes into one revision')
parser.add_argument(
    '--changes', help='get changes in schema', action='store_true')
parser.add_argument(
    '--debug', help='if debug flag passed', action='store_true')

# see https://alembic.sqlalchemy.org/en/latest/offline.html
# if true, pased to u
parser.add_argument(
    '--sql', help='passed to upgrade to indicate that we should spit out sql needed for changes. if true, sql is output to stdout. if file, sql is stored in file')

# spits out sql to create a new database from scratch. compares against the base postgres database
# expects no types or databases
parser.add_argument(
    '--all_sql', help='get all the sql commands that should be run to create db', action='store_true'
)
# spits out sql to incrementally update the database as needed
# it goes through each revision and emits the change. much slower and all_sql should be preferred
parser.add_argument(
    '--progressive_sql', help='get all the sql commands that should be run to create db', action='store_true'
)
parser.add_argument(
    '--file', help='output file for sql generated instead of output buffer. used w/ --all_sql, --progressive_sql or --sql'
)
parser.add_argument(
    '--run_and_all_sql', help='run and all_sql combined so we do not call into this multiple times', action='store_true'
)
# if none is provided, it defaults to the database associated with the username
parser.add_argument(
    '--empty_database', help='with --all_sql or --run_and_all_sql or --squash all, we need an empty database to compare against',
)


def _load_metadata(args):
    sys.path.append(os.path.relpath(args.schema))

    # Read the requested source even after a same-size rewrite in the
    # same second. Cached bytecode can still contain the old IDs.
    source = args.deletion_metadata or os.path.join(args.schema, "schema.py")
    metadata = run_path(source)["get_metadata"]()
    if args.codegen_shared_revisions is not None:
        if args.upgrade is None:
            raise ValueError("codegen shared revisions require an upgrade")
        shared = json.loads(args.codegen_shared_revisions)
        if shared is None:
            metadata.info.pop("shared_revisions", None)
        else:
            metadata.info["shared_revisions"] = shared
    return metadata


def main():
    with warnings.catch_warnings():
        # ignore warnings for now
        # TODO https://github.com/lolopinto/ent/issues/852
        warnings.simplefilter('ignore')

        try:
            args = parser.parse_args()
            metadata = _load_metadata(args)

            if args.fix_edges:
                Runner.fix_edges(metadata, args)
            else:
                r = Runner.from_command_line(metadata, args)
                if args.deletion_metadata and args.apply_deletion is None:
                    print(json.dumps(r.deletion_plan()))
                elif args.upgrade is not None:
                    r.upgrade(revision=args.upgrade, sql=args.sql)
                elif args.downgrade is not None:
                    r.downgrade(args.downgrade, not args.keep_schema_files)
                elif args.history is True:
                    r.history(verbose=args.verbose, last=args.last,
                              rev_range=args.rev_range)
                elif args.revision is True:
                    r.explicit_revision(args.message)
                elif args.current is True:
                    r.current()
                elif args.heads is True:
                    r.heads()
                elif args.branches is True:
                    r.branches()
                elif args.show is not None:
                    r.show(args.show)
                elif args.stamp is not None:
                    r.stamp(args.stamp)
                elif args.edit is not None:
                    r.edit(args.edit)
                elif args.changes:
                    r.changes()
                elif args.merge is not None:
                    r.merge(args.merge, args.message)
                elif args.squash is not None:
                    # all or number to squash together
                    # very different implementations
                    r.squash(args.squash, args.message, database=args.empty_database)
                elif args.all_sql is True:
                    r.all_sql(file=args.file, database=args.empty_database)
                elif args.progressive_sql is True:
                    r.progressive_sql(file=args.file)
                else:
                    # Keep stdout executable when it is the snapshot destination.
                    # File-output callers retain their existing progress stream.
                    with redirect_stdout(sys.stderr) if args.run_and_all_sql and args.file is None else nullcontext():
                        if args.apply_deletion is not None:
                            r.apply_deletion(args.apply_deletion)
                        else:
                            r.run()
                    if args.run_and_all_sql:
                        r.all_sql(file=args.file, database=args.empty_database)

        except Exception as err:
            if args.debug:
                print(args)
            sys.stderr.write("auto_schema error: "+str(err))
            if args.debug or os.getenv('LOCAL_AUTO_SCHEMA') == 'true':
                traceback.print_exception(*sys.exc_info())
            # Reserved for the checked deletion caller in internal/db/delete_schema.go.
            if isinstance(err, RevisionPublicationError):
                raise SystemExit(42) from err
            raise SystemExit(1) from err


# no logic should be in here. everything in main()
if __name__ == '__main__':
    main()
