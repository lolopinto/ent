package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jmoiron/sqlx"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/lolopinto/ent/internal/schema/testhelper"
	_ "github.com/mattn/go-sqlite3"
	"github.com/stretchr/testify/require"
)

func TestDeleteSchema(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "tsent")
	out, err := exec.Command("go", "build", "-o", bin, "..").CombinedOutput()
	require.NoError(t, err, "%s", out)
	t.Run("foreign key", func(t *testing.T) {
		testDeleteSchema(t, bin, false)
	})
	t.Run("inverse association with root resolvers", func(t *testing.T) {
		testDeleteSchema(t, bin, true)
	})
	t.Run("pending table rename", func(t *testing.T) {
		testRejectRename(t, bin)
	})
	t.Run("shared outputs and removed references", func(t *testing.T) {
		testDeleteSharedOutputs(t, bin)
	})
}

func setupDeleteSchema(t *testing.T, bin string) (func(...string) string, func()) {
	t.Helper()
	root := t.TempDir()
	t.Chdir(root)
	t.Setenv("LOCAL_SCRIPT_PATH", "true")
	t.Setenv("ENT_RUNTIME", "node")
	t.Setenv("ENT_POSTGRES_DRIVER", "pg")
	dbPath := filepath.Join(root, "delete.db")
	t.Setenv("DB_CONNECTION_STRING", "sqlite:///"+dbPath)
	run := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(bin, args...).CombinedOutput()
		require.NoError(t, err, "%s", out)
		return string(out)
	}
	src := input.GetAbsoluteRootPathForTest()
	require.NoError(t, os.Symlink(filepath.Join(src, "../node_modules"), "node_modules"))
	require.NoError(t, os.WriteFile("tsconfig.check.json", []byte(fmt.Sprintf(`{
		"compilerOptions": {
			"module": "NodeNext", "target": "ES2020", "lib": ["esnext"],
			"strict": false, "strictNullChecks": true, "skipLibCheck": true,
			"types": ["node"], "rootDir": "/",
			"paths": {"@snowtop/ent": [%q], "@snowtop/ent/*": [%q]}
		},
		"include": ["src"]
	}`, filepath.Join(src, "index.ts"), filepath.Join(src, "*"))), 0644))
	typecheck := func() {
		t.Helper()
		out, err := exec.Command("node_modules/.bin/tsc", "--noEmit", "-p", "tsconfig.check.json").CombinedOutput()
		require.NoError(t, err, "%s", out)
	}

	require.NoError(t, os.MkdirAll("src/schema", 0755))
	return run, typecheck
}

func testDeleteSchema(t *testing.T, bin string, rootResolvers bool) {
	run, typecheck := setupDeleteSchema(t, bin)
	dbPath := "delete.db"
	user := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: { name: StringType() } });
	`)
	relationship := `fields: { userID: UUIDType({ foreignKey: { schema: "User", column: "id" } }) },`
	if rootResolvers {
		require.NoError(t, os.WriteFile("ent.yml", []byte("codegen:\n  generateRootResolvers: true\n"), 0644))
		relationship = `
			fields: { userID: UUIDType({ fieldEdge: { schema: "User" } }) },
			edges: [{ name: "owners", schemaName: "User", inverseEdge: { name: "contacts" } }],`
	}
	contact := testhelper.GetCodeWithSchema(`
		import { ActionOperation, EntSchema, UUIDType } from "{schema}";
		export default new EntSchema({
			` + relationship + `
			actions: [{ operation: ActionOperation.Mutations }],
		});
	`)
	require.NoError(t, os.WriteFile("src/schema/user.ts", []byte(user), 0644))
	require.NoError(t, os.WriteFile("src/schema/contact_schema.ts", []byte(contact), 0644))
	run("codegen")
	checkTables := func(want ...string) {
		t.Helper()
		db, err := sqlx.Connect("sqlite3", "file:"+dbPath+"?mode=ro")
		require.NoError(t, err)
		defer db.Close()
		var got []string
		require.NoError(t, db.Select(&got, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('contacts', 'users') ORDER BY name"))
		require.Equal(t, want, got)
	}
	checkTables("contacts", "users")
	require.FileExists(t, "src/ent/contact.ts")
	require.FileExists(t, "src/ent/generated/contact/actions/contact_builder.ts")
	require.FileExists(t, "src/graphql/generated/mutations/mutation_type.ts")
	if rootResolvers {
		require.FileExists(t, "src/graphql/generated/resolvers/contact_query_type.ts")
	}
	const query = "src/ent/user/query/user_to_contacts_query.ts"
	original, err := os.ReadFile(query)
	require.NoError(t, err)
	custom := append(original, []byte("\n// custom query logic\n")...)
	require.NoError(t, os.WriteFile(query, custom, 0644))

	// Contact still references User. A failed deletion must preserve its source.
	out, err := exec.Command(bin, "delete_schema", "User", "--disable_prompts").CombinedOutput()
	require.Error(t, err, "%s", out)
	require.Contains(t, string(out), "User")
	b, err := os.ReadFile("src/schema/user.ts")
	require.NoError(t, err)
	require.Equal(t, user, string(b))
	require.FileExists(t, "src/ent/user.ts")
	checkTables("contacts", "users")

	if rootResolvers {
		// Cleanup must work even without a saved codegen snapshot.
		require.NoError(t, os.Remove(".ent/schema.json"))
	}
	log := run("delete_schema", "Contact", "--disable_prompts")
	checkBackup(t, query, custom, log)
	checkDeleted := func() {
		t.Helper()
		typecheck()
		checkTables("users")
		require.NoFileExists(t, "src/schema/contact_schema.ts")
		require.NoFileExists(t, "src/ent/contact.ts")
		require.NoDirExists(t, "src/ent/generated/contact")
		require.NoFileExists(t, "src/graphql/generated/resolvers/contact_type.ts")
		require.NoFileExists(t, "src/graphql/generated/mutations/mutation_type.ts")
		require.NoFileExists(t, "src/graphql/generated/resolvers/contact_query_type.ts")
		require.NoFileExists(t, "src/graphql/generated/resolvers/user/user_to_contacts_connection_type.ts")
		require.NoFileExists(t, "src/ent/generated/user_query_base.ts")
		require.NoFileExists(t, query)
		if rootResolvers {
			require.FileExists(t, "src/graphql/generated/resolvers/user_query_type.ts")
		}
		require.FileExists(t, "src/schema/user.ts")
		require.FileExists(t, "src/ent/user.ts")
		for _, name := range []string{".ent/schema.json", "src/ent/internal.ts", "src/graphql/generated/schema.gql"} {
			b, err := os.ReadFile(name)
			require.NoError(t, err)
			require.NotContains(t, string(b), "Contact", name)
			require.NotContains(t, string(b), "contact", name)
		}
	}
	checkDeleted()
	if rootResolvers {
		run("codegen", "--write-all")
	} else {
		run("codegen")
	}
	checkDeleted()

	// The legacy unsuffixed schema filename must also work.
	run("delete_schema", "User", "--disable_prompts")
	require.NoFileExists(t, "src/schema/user.ts")
	require.NoFileExists(t, "src/ent/user.ts")
	checkTables()
	typecheck()
}

func checkBackup(t *testing.T, path string, want []byte, log string) {
	t.Helper()
	require.NoFileExists(t, path)
	backups, err := filepath.Glob(path + "*.bak")
	require.NoError(t, err)
	require.Len(t, backups, 1)
	require.Contains(t, log, backups[0])
	saved, err := os.ReadFile(backups[0])
	require.NoError(t, err)
	require.Equal(t, want, saved)
}

func testRejectRename(t *testing.T, bin string) {
	run, _ := setupDeleteSchema(t, bin)
	source := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: { name: StringType() } });
	`)
	for _, name := range []string{"user", "contact"} {
		require.NoError(t, os.WriteFile("src/schema/"+name+"_schema.ts", []byte(source), 0644))
	}
	run("codegen")
	db, err := sqlx.Connect("sqlite3", "delete.db")
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec(`INSERT INTO users (id, created_at, updated_at, name)
		VALUES ('11111111-1111-4111-8111-111111111111', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'preserved')`)
	require.NoError(t, err)
	snapshot, err := os.ReadFile(".ent/schema.json")
	require.NoError(t, err)
	renamed := strings.Replace(source, "fields:", `tableName: "members", fields:`, 1)
	require.NoError(t, os.WriteFile("src/schema/user_schema.ts", []byte(renamed), 0644))
	out, err := exec.Command(bin, "delete_schema", "Contact", "--disable_prompts").CombinedOutput()
	require.Error(t, err, "%s", out)
	require.Contains(t, string(out), "cannot change table name for node User")
	var name string
	require.NoError(t, db.Get(&name, "SELECT name FROM users"))
	require.Equal(t, "preserved", name)
	var count int
	require.NoError(t, db.Get(&count, "SELECT count(*) FROM contacts"))
	for path, want := range map[string][]byte{
		".ent/schema.json":             snapshot,
		"src/schema/contact_schema.ts": []byte(source),
		"src/schema/user_schema.ts":    []byte(renamed),
	} {
		got, err := os.ReadFile(path)
		require.NoError(t, err)
		require.Equal(t, want, got, path)
	}
	require.FileExists(t, "src/ent/contact.ts")
}

func testDeleteSharedOutputs(t *testing.T, bin string) {
	run, typecheck := setupDeleteSchema(t, bin)
	require.NoError(t, os.MkdirAll("src/schema/patterns", 0755))
	write := func(name, source string) {
		t.Helper()
		require.NoError(t, os.WriteFile("src/schema/"+name+".ts", []byte(testhelper.GetCodeWithSchema(source)), 0644))
	}
	write("patterns/feedback", `
		import { StringType } from "{schema}";
		export const feedback = { name: "feedback", fields: { score: StringType() } };
	`)
	write("contact_schema", `
		import { EntSchema, StringType, StructType, ActionOperation } from "{schema}";
		import { feedback } from "./patterns/feedback.js";
		export default new EntSchema({
			patterns: [feedback],
			fields: { details: StructType({ tsType: "ContactDetails", fields: { email: StringType() } }) },
			actions: [{ operation: ActionOperation.Create, canViewerDo: true }],
		});
	`)
	write("message_schema", `
		import { EntSchema, StringType } from "{schema}";
		import { feedback } from "./patterns/feedback.js";
		export default new EntSchema({ patterns: [feedback], fields: { body: StringType() } });
	`)
	const user = `
		import { ActionOperation, EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: { name: StringType() }, %s });
	`
	write("user_schema", fmt.Sprintf(user, `
		edges: [{ name: "contacts", schemaName: "Contact" }],
		actions: [{ operation: ActionOperation.Create }],
	`))
	run("codegen")
	obsolete := []string{
		"src/graphql/generated/mutations/input/contact_details_input_type.ts",
		"src/graphql/generated/resolvers/contact_details_type.ts",
		"src/graphql/generated/resolvers/can_viewer_do_query_type.ts",
		"src/graphql/generated/resolvers/feedback_type.ts",
		"src/graphql/generated/resolvers/user/user_to_contacts_connection_type.ts",
		"src/ent/generated/user_query_base.ts",
	}
	for _, f := range obsolete {
		require.FileExists(t, f)
	}
	const mixin = "src/ent/mixins/feedback.ts"
	const query = "src/ent/user/query/user_to_contacts_query.ts"
	const action = "src/ent/user/actions/create_user_action.ts"
	custom, err := os.ReadFile(mixin)
	require.NoError(t, err)
	custom = append(custom, []byte("\nexport const customLogic = true;\n")...)
	require.NoError(t, os.WriteFile(mixin, custom, 0644))
	original, err := os.ReadFile(query)
	require.NoError(t, err)
	originalAction, err := os.ReadFile(action)
	require.NoError(t, err)

	// Pending changes on the surviving node have not been through codegen yet.
	write("user_schema", fmt.Sprintf(user, ""))
	log := run("delete_schema", "Contact", "--disable_prompts")
	checkBackup(t, query, original, log)
	checkBackup(t, action, originalAction, log)
	for _, f := range obsolete {
		require.NoFileExists(t, f)
	}
	typecheck()
	run("codegen", "--write-all")
	typecheck()
	b, err := os.ReadFile(mixin)
	require.NoError(t, err)
	require.Equal(t, custom, b)

	log = run("delete_schema", "Message", "--disable_prompts")
	checkBackup(t, mixin, custom, log)
	require.FileExists(t, "src/schema/patterns/feedback.ts")
	require.NoFileExists(t, "src/ent/generated/mixins/feedback_base.ts")
	typecheck()
}
