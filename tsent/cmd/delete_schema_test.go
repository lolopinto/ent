package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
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
}

func testDeleteSchema(t *testing.T, bin string, rootResolvers bool) {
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
	backups, err := filepath.Glob(query + "*.bak")
	require.NoError(t, err)
	require.Len(t, backups, 1)
	require.Contains(t, log, backups[0])
	saved, err := os.ReadFile(backups[0])
	require.NoError(t, err)
	require.Equal(t, custom, saved)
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
