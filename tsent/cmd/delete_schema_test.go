package cmd

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/jmoiron/sqlx"
	"github.com/lolopinto/ent/internal/schema/testhelper"
	_ "github.com/mattn/go-sqlite3"
	"github.com/stretchr/testify/require"
)

func TestDeleteSchema(t *testing.T) {
	root := t.TempDir()
	bin := filepath.Join(root, "tsent")
	out, err := exec.Command("go", "build", "-o", bin, "..").CombinedOutput()
	require.NoError(t, err, "%s", out)
	t.Chdir(root)
	t.Setenv("LOCAL_SCRIPT_PATH", "true")
	t.Setenv("ENT_RUNTIME", "node")
	t.Setenv("ENT_POSTGRES_DRIVER", "pg")
	dbPath := filepath.Join(root, "delete.db")
	t.Setenv("DB_CONNECTION_STRING", "sqlite:///"+dbPath)
	run := func(args ...string) {
		t.Helper()
		out, err := exec.Command(bin, args...).CombinedOutput()
		require.NoError(t, err, "%s", out)
	}

	require.NoError(t, os.MkdirAll("src/schema", 0755))
	user := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: { name: StringType() } });
	`)
	contact := testhelper.GetCodeWithSchema(`
		import { ActionOperation, EntSchema, UUIDType } from "{schema}";
		export default new EntSchema({
			fields: { userID: UUIDType({ fieldEdge: { schema: "User" } }) },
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

	// Contact still references User. A failed deletion must preserve its source.
	out, err = exec.Command(bin, "delete_schema", "User", "--disable_prompts").CombinedOutput()
	require.Error(t, err, "%s", out)
	require.Contains(t, string(out), "User")
	b, err := os.ReadFile("src/schema/user.ts")
	require.NoError(t, err)
	require.Equal(t, user, string(b))
	require.FileExists(t, "src/ent/user.ts")
	checkTables("contacts", "users")

	run("delete_schema", "Contact", "--disable_prompts")
	checkDeleted := func() {
		t.Helper()
		checkTables("users")
		require.NoFileExists(t, "src/schema/contact_schema.ts")
		require.NoFileExists(t, "src/ent/contact.ts")
		require.NoDirExists(t, "src/ent/generated/contact")
		require.NoFileExists(t, "src/graphql/generated/resolvers/contact_type.ts")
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
	run("codegen")
	checkDeleted()

	// The legacy unsuffixed schema filename must also work.
	run("delete_schema", "User", "--disable_prompts")
	require.NoFileExists(t, "src/schema/user.ts")
	require.NoFileExists(t, "src/ent/user.ts")
	checkTables()
}
