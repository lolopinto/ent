package tscode

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/ent/config"
	"github.com/lolopinto/ent/ent/data"
	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/fns"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/change"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/require"
)

func useSQLiteForCodegen(t *testing.T) {
	t.Helper()
	previous := config.Get().DB
	t.Cleanup(func() { require.NoError(t, data.ResetDB(nil, previous)) })
	require.NoError(t, data.ResetDB(nil, &config.DBConfig{Dialect: string(config.SQLite), FilePath: ":memory:"}))
}

func TestRemovedPatternPreservesEditableMixin(t *testing.T) {
	root := t.TempDir()
	p, err := codegen.NewTestCodegenProcessor(filepath.Join(root, "src/schema"), &schema.Schema{}, &codegen.CodegenConfig{})
	require.NoError(t, err)
	p.ChangeMap["feedback"] = []change.Change{{Change: change.RemovePattern, Name: "feedback"}}
	mixin := filepath.Join(root, "src/ent/mixins/feedback.ts")
	baseFile := filepath.Join(root, "src/ent/generated/mixins/feedback_base.ts")
	for _, path := range []string{mixin, baseFile} {
		require.NoError(t, os.MkdirAll(filepath.Dir(path), 0755))
		require.NoError(t, os.WriteFile(path, []byte("source"), 0644))
	}
	p.Config.SetDummyWrite(true)
	require.Empty(t, new(Step).processDeletedPatterns(p))
	p.Config.SetDummyWrite(false)
	step := &Step{BackupRemovedFiles: true}
	require.NoError(t, fns.RunParallel(step.processDeletedPatterns(p)))
	require.NoFileExists(t, baseFile)
	require.NoFileExists(t, mixin)
	backups, err := filepath.Glob(mixin + ".*.bak")
	require.NoError(t, err)
	require.Len(t, backups, 1)
}

func TestEntityOwnsOverriddenMixinReads(t *testing.T) {
	useSQLiteForCodegen(t)
	root := t.TempDir()
	stringField := func(name, pattern string) *input.Field {
		return &input.Field{Name: name, Type: &input.FieldType{DBType: input.String}, PatternName: pattern}
	}
	deferred := func(pattern string) *input.Field {
		f := stringField("description", pattern)
		f.FetchOnDemand = true
		return f
	}
	private := func(pattern string) *input.Field {
		f := stringField("code", pattern)
		f.Private = &input.PrivateOptions{}
		return f
	}
	tags := func(pattern string) *input.Field {
		return &input.Field{Name: "tags", PatternName: pattern, Nullable: true, Type: &input.FieldType{
			DBType: input.List, NullableContents: true, ListElemType: &input.FieldType{
				DBType: input.StringEnum, Type: "Tag", GraphQLType: "Tag", Values: []string{"ONE", "TWO"},
			},
		}}
	}
	yes := true
	s, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, &input.Schema{
		Patterns: map[string]*input.Pattern{
			"contact": {Name: "contact", Fields: []*input.Field{
				stringField("nickname", ""), stringField("handle", ""), stringField("label", ""),
			}},
			"credentials": {Name: "credentials", Fields: []*input.Field{private(""), tags("")}},
			"details":     {Name: "details", Fields: []*input.Field{deferred("")}},
		},
		Nodes: map[string]*input.Node{
			"Account": {
				Fields: []*input.Field{
					{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
					deferred("details"), private("credentials"), tags("credentials"),
					{Name: "ranks", Type: &input.FieldType{
						DBType: input.List, NullableContents: true, ListElemType: &input.FieldType{
							DBType: input.IntEnum, IntEnumMap: map[string]int{"FIRST": 1, "SECOND": 2},
						},
					}},
					{Name: "statuses", Type: &input.FieldType{
						DBType: input.List, NullableContents: true, ListElemType: &input.FieldType{
							DBType: input.StringEnum, Values: []string{"OPEN", "CLOSED"}, DisableUnknownType: true,
						},
					}},
				},
				Patterns: []string{"details", "credentials"},
				FieldOverrides: map[string]*input.FieldOverride{
					"description": {StorageKey: "bio"},
					"code":        {StorageKey: "account_code"},
					"tags":        {StorageKey: "account_tags"},
				},
			},
			"Profile": {
				Fields: []*input.Field{
					{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
					stringField("nickname", "contact"), stringField("handle", "contact"), stringField("label", "contact"), deferred("details"),
				},
				Patterns:       []string{"contact", "details"},
				FieldOverrides: map[string]*input.FieldOverride{"nickname": {Nullable: &yes}, "handle": {StorageKey: "public_handle"}},
			},
		},
	}, base.TypeScript)
	require.NoError(t, err)
	processor, err := codegen.NewTestCodegenProcessor(filepath.Join(root, "src/schema"), s, &codegen.CodegenConfig{})
	require.NoError(t, err)
	require.NoError(t, processor.Run([]codegen.Step{new(Step)}, "", codegen.DisablePrompts(), codegen.DisableFormat(), codegen.FromTest()))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "src/schema"), 0755))
	for _, name := range []string{"profile.ts", "account.ts"} {
		require.NoError(t, os.WriteFile(filepath.Join(root, "src/schema", name), []byte("export default {fields: {}};"), 0644))
	}
	t.Run("overridden storage keys", func(t *testing.T) {
		checkGeneratedTypes(t, root, "account_base.ts", true)
	})
	t.Run("all fields deferred", func(t *testing.T) {
		checkGeneratedTypes(t, root, "mixins/details_base.ts", true)
	})
	cmd := exec.Command("node", "--import", "tsx", "-e", `
		const assert = require("node:assert/strict");
		const {test} = require("node:test");
		require("tsconfig-paths").register({baseUrl: process.cwd(), paths: {
			"@snowtop/ent": ["src/index.ts"], "@snowtop/ent/*": ["src/*"], "src/*": [process.argv[1]+"/src/*"],
		}});
		const {DB, IDViewer} = require("@snowtop/ent");
		const {withReadSnapshot, withTransactionScope} = require("@snowtop/ent/action");
		delete process.env.DB_CONNECTION_STRING;
		DB.initDB({connectionString: "sqlite:///"});
		const {Profile, Account} = require("src/ent/internal");
		test("enum list with unknown fallback disabled", () => {
			const account = new Account({}, {
				id: "person", account_code: "abc", account_tags: null, ranks: [], statuses: '["OPEN",null]',
			});
			assert.deepEqual(account.statuses, ["OPEN", null]);
		});
		test("SQLite load and deferred pattern fields", async () => {
			const db = DB.getInstance().getSQLiteClient();
			try {
				db.execSync("CREATE TABLE profiles (id TEXT, nickname TEXT, public_handle TEXT, label TEXT, description TEXT)");
				db.execSync("INSERT INTO profiles VALUES ('person', null, 'ada', 'Person', 'before')");
				const profile = await Profile.loadX(new IDViewer("person"), "person");
				db.execSync("UPDATE profiles SET description = 'after'");
				assert.equal(await profile.description(), "after");
				// Cached values must not bypass the receiver check.
				await assert.rejects(withReadSnapshot(() => profile.description()), /reload/);
				await assert.rejects(withTransactionScope(async tx => {
					const current = await Profile.loadX(profile.viewer, "person");
					assert.equal(await current.description(), "after");
					await tx.exec("UPDATE profiles SET description = 'provisional'");
					const fresh = await Profile.loadX(profile.viewer, "person");
					assert.equal(await fresh.description(), "provisional");
					await current.description();
				}), /reload/);
				db.execSync("CREATE TABLE accounts (id TEXT, bio TEXT, account_code TEXT, account_tags TEXT, ranks TEXT, statuses TEXT)");
				const tags = ["ONE", null, "TWO"], ranks = [1, null, 2], statuses = ["OPEN", null, "CLOSED"];
				db.execSync("INSERT INTO accounts VALUES ('person', 'before', 'abc', ?, ?, ?)",
					[tags, ranks, statuses].map(values => JSON.stringify(values)));
				const account = await Account.loadX(new IDViewer("person"), "person");
				assert.equal(account.code, "abc");
				assert.deepEqual(account.tags, tags);
				assert.deepEqual(account.ranks, ranks);
				assert.deepEqual(account.statuses, statuses);
				db.execSync("UPDATE accounts SET bio = 'after'");
				// A failed attempt must not prime an unloaded field on the outer Ent.
				await assert.rejects(withTransactionScope(async tx => {
					await tx.exec("UPDATE accounts SET bio = 'rolled back'");
					await account.description();
				}), /reload/);
				assert.equal(await account.description(), "after");
			} finally {
				await DB.getInstance().endPool();
			}
		});
		function load(values) {
			return new Profile({}, {id: "id", nickname: "Ada", public_handle: "ada", label: "Person", ...values});
		}
		test("nullable", () => assert.equal(load({nickname: null}).nickname, null));
		test("storage key", () => assert.equal(load({}).handle, "ada"));
		test("required override", () => assert.throws(() => load({public_handle: null}), /public_handle/));
		test("inherited", () => assert.throws(() => load({label: null}), /label/));
		test("preview", () => assert.equal(new Profile({}, {public_handle: "preview"}, "createPrivacy").handle, "preview"));
	`, root)
	cmd.Dir = "../../ts"
	out, err := cmd.CombinedOutput()
	require.NoError(t, err, "%s", out)
}
