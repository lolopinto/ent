package cmd

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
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
	t.Run("interrupted preview and pending revisions", func(t *testing.T) {
		testDeletionHistory(t, bin)
	})
	t.Run("failed migration is not replayed", func(t *testing.T) {
		testFailedDeletion(t, bin)
	})
	t.Run("first revision after restoring SQL snapshot", func(t *testing.T) {
		testDeletionFromSnapshot(t, bin, false)
	})
	t.Run("recover revision after publication failure", func(t *testing.T) {
		testDeletionFromSnapshot(t, bin, true)
	})
	t.Run("foreign key", func(t *testing.T) {
		testDeleteSchema(t, bin, false)
	})
	t.Run("inverse association with root resolvers", func(t *testing.T) {
		testDeleteSchema(t, bin, true)
	})
	t.Run("clean state and cancellation", func(t *testing.T) {
		testDeletionPreflight(t, bin)
	})
	t.Run("shared outputs and pattern queries", func(t *testing.T) {
		testDeleteSharedOutputs(t, bin)
	})
	t.Run("imported schema module", func(t *testing.T) {
		testDeletionImports(t, bin)
	})
	t.Run("generated re-exports", func(t *testing.T) {
		testDeletionBarrel(t, bin)
	})
	t.Run("SQL export failure", func(t *testing.T) {
		testDeletionSQLExport(t, bin)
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
	// Exercise the checked-out migration runner with the installed CLI entry point.
	t.Setenv("PYTHONPATH", filepath.Join(src, "../../python/auto_schema"))
	require.NoError(t, os.Symlink(filepath.Join(src, "../node_modules"), "node_modules"))
	require.NoError(t, os.WriteFile("tsconfig.json", []byte(fmt.Sprintf(`{
		"compilerOptions": {
			"module": "NodeNext", "customConditions": ["development"], "target": "ES2020", "lib": ["esnext"],
			"strict": false, "strictNullChecks": true, "skipLibCheck": true,
			"types": ["node"], "rootDir": "/",
			"paths": {"@snowtop/ent": [%q], "@snowtop/ent/*": [%q]}
		},
		"include": ["src"]
	}`, filepath.Join(src, "index.ts"), filepath.Join(src, "*"))), 0644))
	typecheck := func() {
		t.Helper()
		out, err := exec.Command("node_modules/.bin/tsc", "--noEmit", "-p", "tsconfig.json").CombinedOutput()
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

	// The command must leave unrelated files alone, even within the deleted package.
	const manual = "src/ent/contact/actions/helper.ts"
	require.NoError(t, os.WriteFile(manual, []byte("export const value = true;"), 0644))
	log := run("delete_schema", "Contact", "--disable_prompts")
	checkBackup(t, query, custom, log)
	checkDeleted := func() {
		t.Helper()
		typecheck()
		checkTables("users")
		require.NoFileExists(t, "src/schema/contact_schema.ts")
		require.NoFileExists(t, "src/ent/contact.ts")
		require.NoFileExists(t, "src/ent/generated/contact/actions/contact_builder.ts")
		require.FileExists(t, manual)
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

	if !rootResolvers {
		// A solution config can report success without checking any sources.
		// When deleting the last node there are no surviving schemas to count.
		require.NoError(t, os.WriteFile("src/app.ts", []byte(`export type Owner = import("./ent").User;`), 0644))
		typecheck()
		require.NoError(t, os.Rename("tsconfig.json", "tsconfig.app.json"))
		require.NoError(t, os.WriteFile("tsconfig.json", []byte(`{"files":[],"references":[{"path":"./tsconfig.app.json"}]}`), 0644))
		out, err := exec.Command(bin, "delete_schema", "User", "--disable_prompts").CombinedOutput()
		require.Error(t, err, "%s", out)
		require.Contains(t, string(out), "tsconfig.json did not check")
		require.FileExists(t, "src/schema/user.ts")
		checkTables("users")
		require.NoError(t, os.Rename("tsconfig.app.json", "tsconfig.json"))
		require.NoError(t, os.Remove("src/app.ts"))
	}

	// The legacy unsuffixed schema filename must also work.
	cmd := exec.Command(bin, "delete_schema", "User")
	cmd.Stdin = strings.NewReader("y\n")
	out, err = cmd.CombinedOutput()
	if rootResolvers {
		// No per-entity resolvers or custom queries would survive.
		require.Error(t, err, "%s", out)
		require.Contains(t, string(out), "root query")
		require.FileExists(t, "src/schema/user.ts")
		checkTables("users")
		typecheck()
		return
	}
	require.NoError(t, err, "%s", out)
	require.Equal(t, 1, strings.Count(string(out), "Y/N"))
	require.NoFileExists(t, "src/schema/user.ts")
	require.NoFileExists(t, "src/ent/user.ts")
	checkTables()
	typecheck()
	out, err = exec.Command("node", "-e", `
		const {buildSchema, assertValidSchema} = require("graphql");
		assertValidSchema(buildSchema(require("fs").readFileSync("src/graphql/generated/schema.gql", "utf8")));
	`).CombinedOutput()
	require.NoError(t, err, "%s", out)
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

func testDeletionPreflight(t *testing.T, bin string) {
	run, typecheck := setupDeleteSchema(t, bin)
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
	read := func(path string) []byte {
		t.Helper()
		b, err := os.ReadFile(path)
		require.NoError(t, err)
		return b
	}
	const snapshot = ".ent/schema.json"
	const contact = "src/schema/contact_schema.ts"
	const user = "src/schema/user_schema.ts"
	clean := read(snapshot)
	reject := func(answer, reason string) {
		t.Helper()
		original := map[string][]byte{}
		for _, f := range []string{contact, user, "src/ent/contact.ts", "src/schema/schema.py", "src/graphql/generated/schema.gql"} {
			original[f] = read(f)
		}
		if _, err := os.Stat(snapshot); err == nil {
			original[snapshot] = read(snapshot)
		}
		args := []string{"delete_schema", "Contact"}
		if answer == "" {
			args = append(args, "--disable_prompts")
		}
		cmd := exec.Command(bin, args...)
		cmd.Stdin = strings.NewReader(answer)
		out, err := cmd.CombinedOutput()
		require.Error(t, err, "%s", out)
		require.Contains(t, string(out), reason)
		if answer == "" {
			require.NotContains(t, string(out), "Y/N")
		}
		for path, want := range original {
			require.Equal(t, want, read(path), path)
		}
		var name string
		require.NoError(t, db.Get(&name, "SELECT name FROM users"))
		require.Equal(t, "preserved", name)
		var count int
		require.NoError(t, db.Get(&count, "SELECT count(*) FROM contacts"))
	}

	reject("n\n", "Y/N")
	require.NoError(t, os.WriteFile("ent.yml", []byte("codegen:\n  userOverridenFiles: [src/ent/contact.ts]\n"), 0644))
	reject("", "overridden file src/ent/contact.ts")
	require.NoError(t, os.Remove("ent.yml"))
	renamed := strings.Replace(source, "fields:", `tableName: "members", fields:`, 1)
	require.NoError(t, os.WriteFile(user, []byte(renamed), 0644))
	reject("", "schema.json")
	require.NoError(t, os.Remove(snapshot))
	reject("", "schema.json")
	require.NoFileExists(t, snapshot)
	require.NoError(t, os.WriteFile(snapshot, clean, 0644))
	pending := strings.Replace(source, "fields: {", "fields: { email: StringType(),", 1)
	require.NoError(t, os.WriteFile(user, []byte(pending), 0644))
	reject("", "schema.json")
	require.NoError(t, os.WriteFile(user, []byte(source), 0644))

	// Pulled migrations can leave the ignored local snapshot behind the DB.
	var stale map[string]any
	require.NoError(t, json.Unmarshal(clean, &stale))
	delete(stale["schemas"].(map[string]any), "Contact")
	data, err := json.Marshal(stale)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(snapshot, data, 0644))
	run("upgrade")
	reject("", "schema.json")
	require.NoError(t, os.WriteFile(snapshot, clean, 0644))

	// A current snapshot alone cannot rule out destructive changes in the DB.
	waiting := exec.Command(bin, "delete_schema", "Contact")
	stdin, err := waiting.StdinPipe()
	require.NoError(t, err)
	stdout, err := waiting.StdoutPipe()
	require.NoError(t, err)
	require.NoError(t, waiting.Start())
	defer stdin.Close()
	reader := bufio.NewReader(stdout)
	waitForDeletionPrompt(t, reader)
	_, err = db.Exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)")
	require.NoError(t, err)
	_, err = stdin.Write([]byte("y\n"))
	require.NoError(t, err)
	message, err := io.ReadAll(reader)
	require.NoError(t, err)
	require.Error(t, waiting.Wait())
	require.Contains(t, string(message), "unrelated")
	require.Equal(t, clean, read(snapshot))
	require.Equal(t, source, string(read(contact)))

	reject("", "unrelated")
	var count int
	require.NoError(t, db.Get(&count, "SELECT count(*) FROM unrelated"))
	_, err = db.Exec("DROP TABLE unrelated")
	require.NoError(t, err)

	// Regeneration errors must now occur before migration, including with
	// prompts disabled. Keep the previous schema, revision and data intact.
	const output = "src/graphql/generated/schema.gql"
	require.NoError(t, os.Remove(output))
	require.NoError(t, os.Mkdir(output, 0755))
	out, err := exec.Command(bin, "delete_schema", "Contact", "--disable_prompts").CombinedOutput()
	require.Error(t, err, "%s", out)
	require.Contains(t, string(out), "schema.gql")
	require.Equal(t, clean, read(snapshot))
	require.Equal(t, source, string(read(contact)))
	require.NoError(t, db.Get(&count, "SELECT count(*) FROM contacts"))
	require.NoError(t, os.Remove(output))
	run("codegen", "--write-all")
	require.Equal(t, clean, read(snapshot))
	typecheck()
}

func waitForDeletionPrompt(t *testing.T, reader *bufio.Reader) {
	t.Helper()
	for {
		msg, err := reader.ReadString(':')
		require.NoError(t, err, msg)
		if strings.Contains(msg, "Y/N") {
			return
		}
	}
}

func testDeletionBarrel(t *testing.T, bin string) {
	run, typecheck := setupDeleteSchema(t, bin)
	source := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: { name: StringType() } });
	`)
	require.NoError(t, os.WriteFile("src/schema/contact_schema.ts", []byte(source), 0644))
	// Like immutable_defaults, a surviving schema imports its own type from
	// the generated barrel. Its old re-exports disappear during regeneration.
	const document = "src/schema/document_schema.ts"
	survivor := source + `
		import type { Document } from "../ent";
		export type Self = Document;
	`
	require.NoError(t, os.WriteFile(document, []byte(survivor), 0644))
	run("codegen")
	typecheck()
	db, err := sqlx.Connect("sqlite3", "delete.db")
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec("INSERT INTO contacts VALUES ('c', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'keep')")
	require.NoError(t, err)
	// A real type-only use through that same barrel must still block deletion.
	require.NoError(t, os.WriteFile(document, []byte(survivor+`export type Owner = import("../ent").Contact;`), 0644))
	typecheck()
	out, err := exec.Command(bin, "delete_schema", "Contact", "--disable_prompts").CombinedOutput()
	require.Error(t, err, "%s", out)
	require.Contains(t, string(out), "document_schema.ts")
	var name string
	require.NoError(t, db.Get(&name, "SELECT name FROM contacts"))
	require.Equal(t, "keep", name)
	require.NoError(t, os.WriteFile(document, []byte(survivor), 0644))
	run("delete_schema", "Contact", "--disable_prompts")
	typecheck()
	run("codegen")
	typecheck()
	require.NoFileExists(t, "src/ent/contact.ts")
}

func testDeletionImports(t *testing.T, bin string) {
	run, typecheck := setupDeleteSchema(t, bin)
	const user = "src/schema/user_schema.ts"
	require.NoError(t, os.WriteFile("package.json", []byte(`{
		"type":"commonjs", "imports":{"#src/*":{"node":{"development":"./src/*.ts","default":"./dist/*.js"}}}
	}`), 0644))
	source := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		export const named = { name: "named", fields: { name: StringType() } };
		export default new EntSchema({ patterns: [named], fields: { email: StringType() } });
	`)
	require.NoError(t, os.WriteFile(user, []byte(source), 0644))
	contact := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		import { named } from "#src/schema/user_schema";
		export default new EntSchema({ patterns: [named], fields: { phone: StringType() } });
	`)
	require.NoError(t, os.WriteFile("src/schema/contact_schema.ts", []byte(contact), 0644))
	run("codegen")
	typecheck()
	db, err := sqlx.Connect("sqlite3", "delete.db")
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec("INSERT INTO users (id,created_at,updated_at,name,email) VALUES ('u', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'retained', 'a@example.com')")
	require.NoError(t, err)
	out, err := exec.Command(bin, "delete_schema", "User", "--disable_prompts").CombinedOutput()
	require.Error(t, err, "%s", out)
	require.Contains(t, string(out), "user_schema")
	got, err := os.ReadFile(user)
	require.NoError(t, err)
	require.Equal(t, source, string(got))
	run("codegen")
	typecheck()
	var name string
	require.NoError(t, db.Get(&name, "SELECT name FROM users"))
	require.Equal(t, "retained", name)
}

func testDeletionFromSnapshot(t *testing.T, bin string, failPublication bool) {
	writeSchemas := func() {
		t.Helper()
		user := testhelper.GetCodeWithSchema(`
			import { EntSchema, StringType } from "{schema}";
			export default new EntSchema({ fields: { name: StringType() } });
		`)
		contact := testhelper.GetCodeWithSchema(`
			import { EntSchema, UUIDType } from "{schema}";
			export default new EntSchema({
				fields: { userID: UUIDType({ foreignKey: { schema: "User", column: "id" } }) },
			});
		`)
		require.NoError(t, os.WriteFile("src/schema/user_schema.ts", []byte(user), 0644))
		require.NoError(t, os.WriteFile("src/schema/contact_schema.ts", []byte(contact), 0644))
	}
	export, _ := setupDeleteSchema(t, bin)
	writeSchemas()
	require.NoError(t, os.WriteFile("ent.yml", []byte("codegen:\n  schemaSQLFilePath: src/schema/schema.sql\n  databaseToCompareTo: comparison.db\n"), 0644))
	export("codegen")
	snapshot, err := os.ReadFile("src/schema/schema.sql")
	require.NoError(t, err)

	// A standalone snapshot has an empty alembic_version and no revision files.
	run, typecheck := setupDeleteSchema(t, bin)
	writeSchemas()
	db, err := sqlx.Connect("sqlite3", "delete.db")
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec(string(snapshot))
	require.NoError(t, err)
	_, err = db.Exec(`INSERT INTO users VALUES ('u', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'kept');
		INSERT INTO contacts VALUES ('c', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'u')`)
	require.NoError(t, err)
	run("codegen")
	require.NoDirExists(t, "src/schema/versions")
	const query = "src/ent/user/query/user_to_contacts_query.ts"
	original, err := os.ReadFile(query)
	require.NoError(t, err)
	custom := append(original, []byte("\nexport const custom = true;\n")...)
	require.NoError(t, os.WriteFile(query, custom, 0644))
	typecheck()
	if failPublication {
		// Use Alembic's post-write hook to occupy the destination after the
		// directory check, once we know the generated revision's filename.
		hooks := t.TempDir()
		versions, err := filepath.Abs("src/schema/versions")
		require.NoError(t, err)
		t.Setenv("TEST_VERSIONS", versions)
		t.Setenv("PATH", hooks+string(os.PathListSeparator)+os.Getenv("PATH"))
		require.NoError(t, os.WriteFile(filepath.Join(hooks, "ruff"), []byte(`#!/bin/sh
mkdir "$TEST_VERSIONS/$(basename "$2")"
`), 0755))
	}
	out, err := exec.Command(bin, "delete_schema", "Contact", "--disable_prompts").CombinedOutput()
	log := string(out)
	if failPublication {
		require.Error(t, err, log)
		require.Contains(t, log, "Do not retry deletion")
		require.Contains(t, log, "Source files and backups are updated")
		stages, err := filepath.Glob("../.ent-delete-*")
		require.NoError(t, err)
		require.Len(t, stages, 1)
		require.Contains(t, log, filepath.Base(stages[0]))
		require.FileExists(t, filepath.Join(stages[0], ".ent/schema.json"))
	} else {
		require.NoError(t, err, log)
	}
	checkBackup(t, query, custom, log)
	require.NoFileExists(t, "src/schema/contact_schema.ts")
	require.NoFileExists(t, "src/ent/contact.ts")
	var revision string
	require.NoError(t, db.Get(&revision, "SELECT version_num FROM alembic_version"))
	if failPublication {
		pending, err := filepath.Glob("src/schema/.ent/delete-*/" + revision + "_*.py")
		require.NoError(t, err)
		require.Len(t, pending, 1)
		require.Contains(t, log, filepath.Base(pending[0]))
		// The only manual recovery step should be restoring the applied revision.
		dest := filepath.Join("src/schema/versions", filepath.Base(pending[0]))
		require.NoError(t, os.Remove(dest))
		require.NoError(t, os.Rename(pending[0], dest))
	}
	files, err := filepath.Glob("src/schema/versions/" + revision + "_*.py")
	require.NoError(t, err)
	require.Len(t, files, 1)
	run("codegen")
	checkBackup(t, query, custom, log)
	var count int
	require.NoError(t, db.Get(&count, "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='contacts'"))
	require.Zero(t, count)
	require.NoError(t, db.Get(&count, "SELECT count(*) FROM users WHERE name='kept'"))
	require.Equal(t, 1, count)
	typecheck()
}

func testDeletionSQLExport(t *testing.T, bin string) {
	run, typecheck := setupDeleteSchema(t, bin)
	require.NoError(t, os.WriteFile("ent.yml", []byte("codegen:\n  schemaSQLFilePath: src/schema/schema.sql\n  databaseToCompareTo: comparison.db\n"), 0644))
	source := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: { name: StringType() } });
	`)
	for _, name := range []string{"user", "contact"} {
		require.NoError(t, os.WriteFile("src/schema/"+name+"_schema.ts", []byte(source), 0644))
	}
	run("codegen")
	comparison, err := sqlx.Connect("sqlite3", "comparison.db")
	require.NoError(t, err)
	defer comparison.Close()
	_, err = comparison.Exec("CREATE TABLE unrelated (id INTEGER)")
	require.NoError(t, err)
	out, err := exec.Command(bin, "delete_schema", "Contact", "--disable_prompts").CombinedOutput()
	require.Error(t, err, "%s", out)
	require.Contains(t, string(out), "database migration succeeded")
	require.Contains(t, string(out), "SQL snapshot")
	require.NotContains(t, string(out), "migration failed")
	checkBackup(t, "src/schema/contact_schema.ts", []byte(source), string(out))
	require.NoFileExists(t, "src/schema/contact_schema.ts")
	typecheck()
	require.Contains(t, string(out), "auto_schema --all_sql")
	require.NoError(t, os.WriteFile("ent.yml", []byte("codegen:\n  schemaSQLFilePath: src/schema/schema.sql\n  databaseToCompareTo: new.db\n"), 0644))
	export := exec.Command("auto_schema", "--all_sql", "-s", "src/schema", "-e", os.Getenv("DB_CONNECTION_STRING"), "--empty_database", "new.db", "--file", "src/schema/schema.sql")
	out, err = export.CombinedOutput()
	require.NoError(t, err, "%s", out)
	snapshot, err := os.ReadFile("src/schema/schema.sql")
	require.NoError(t, err)
	require.Contains(t, string(snapshot), "users")
	require.NotContains(t, string(snapshot), "contacts")
	db, err := sqlx.Connect("sqlite3", "delete.db")
	require.NoError(t, err)
	defer db.Close()
	var count int
	require.NoError(t, db.Get(&count, "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='contacts'"))
	require.Zero(t, count)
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
		export const feedback = {
			name: "feedback", fields: { score: StringType() },
			edges: [{ name: "likers", schemaName: "User", edgeConstName: "ObjectToLikers",
				inverseEdge: { name: "likes", edgeConstName: "UserToLikes" } }],
		};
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
	write("user_schema", `
		import { EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: { name: StringType() } });
	`)
	run("codegen")
	obsolete := []string{
		"src/graphql/generated/mutations/input/contact_details_input_type.ts",
		"src/graphql/generated/resolvers/contact_details_type.ts",
		"src/graphql/generated/resolvers/can_viewer_do_query_type.ts",
		"src/graphql/generated/resolvers/feedback_type.ts",
	}
	for _, f := range obsolete {
		require.FileExists(t, f)
	}
	const mixin = "src/ent/mixins/feedback.ts"
	const query = "src/ent/patterns/query/object_to_likers_query.ts"
	custom, err := os.ReadFile(mixin)
	require.NoError(t, err)
	custom = append(custom, []byte("\nexport const customLogic = true;\n")...)
	require.NoError(t, os.WriteFile(mixin, custom, 0644))
	original, err := os.ReadFile(query)
	require.NoError(t, err)
	original = append(original, []byte("\n// retained pattern customization\n")...)
	require.NoError(t, os.WriteFile(query, original, 0644))

	run("delete_schema", "Contact", "--disable_prompts")
	got, err := os.ReadFile(query)
	require.NoError(t, err)
	require.Equal(t, original, got)
	for _, f := range obsolete {
		require.NoFileExists(t, f)
	}
	typecheck()
	run("codegen", "--write-all")
	typecheck()
	b, err := os.ReadFile(mixin)
	require.NoError(t, err)
	require.Equal(t, custom, b)

	log := run("delete_schema", "Message", "--disable_prompts")
	checkBackup(t, query, original, log)
	checkBackup(t, mixin, custom, log)
	require.FileExists(t, "src/schema/patterns/feedback.ts")
	require.NoFileExists(t, "src/ent/generated/mixins/feedback_base.ts")
	typecheck()
	run("codegen", "--write-all")
	typecheck()
}

// A matching database shape cannot establish that the migration history is
// current. Two unapplied revisions may drop and recreate the same table.
func testDeletionHistory(t *testing.T, bin string) {
	run, _ := setupDeleteSchema(t, bin)
	const user = "src/schema/user_schema.ts"
	const contact = "src/schema/contact_schema.ts"
	source := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: {name: StringType()} });
	`)
	require.NoError(t, os.WriteFile(contact, []byte(source), 0644))
	// Check the original file even when the loader runs in a different directory.
	path, err := filepath.Abs(contact)
	require.NoError(t, err)
	userSource := source + fmt.Sprintf(`
		import { existsSync } from "node:fs";
		if (!existsSync(%q)) throw new Error("source hidden during preview");
	`, path)
	require.NoError(t, os.WriteFile(user, []byte(userSource), 0644))
	run("codegen")
	db, err := sqlx.Connect("sqlite3", "delete.db")
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec("INSERT INTO contacts VALUES ('c', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'retained')")
	require.NoError(t, err)
	cmd := exec.Command(bin, "delete_schema", "Contact")
	stdin, err := cmd.StdinPipe()
	require.NoError(t, err)
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	require.NoError(t, err)
	require.NoError(t, cmd.Start())
	waitForDeletionPrompt(t, bufio.NewReader(stdout))
	require.NoError(t, cmd.Process.Signal(os.Interrupt))
	require.Error(t, cmd.Wait())
	leftovers, err := filepath.Glob("../.ent-delete-*")
	require.NoError(t, err)
	require.Empty(t, leftovers)
	require.FileExists(t, contact)
	run("codegen")
	var got string
	require.NoError(t, db.Get(&got, "SELECT name FROM contacts"))
	require.Equal(t, "retained", got)

	require.NoError(t, os.Remove(user))
	run("codegen")
	require.NoError(t, os.WriteFile(user, []byte(userSource), 0644))
	run("codegen")
	run("downgrade", "--keep_schema_files", "--", "-2")
	_, err = db.Exec("INSERT INTO users VALUES ('u', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'survivor')")
	require.NoError(t, err)
	original, err := os.ReadFile(".ent/schema.json")
	require.NoError(t, err)
	out, err := exec.Command(bin, "delete_schema", "Contact", "--disable_prompts").CombinedOutput()
	require.Error(t, err, "%s", out)
	require.Contains(t, string(out), "migration heads")
	require.FileExists(t, contact)
	saved, err := os.ReadFile(".ent/schema.json")
	require.NoError(t, err)
	require.Equal(t, original, saved)
	require.NoError(t, db.Get(&got, "SELECT name FROM contacts"))
	require.Equal(t, "retained", got)
	require.NoError(t, db.Get(&got, "SELECT name FROM users"))
	require.Equal(t, "survivor", got)
}

func testFailedDeletion(t *testing.T, bin string) {
	run, typecheck := setupDeleteSchema(t, bin)
	source := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: { name: StringType() } });
	`)
	const path = "src/schema/contact_schema.ts"
	require.NoError(t, os.WriteFile(path, []byte(source), 0644))
	run("codegen")
	db, err := sqlx.Connect("sqlite3", "delete.db")
	require.NoError(t, err)
	defer db.Close()
	db.SetMaxOpenConns(1)
	insert := func(name string) {
		t.Helper()
		_, err := db.Exec("INSERT INTO contacts VALUES (?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)", name, name)
		require.NoError(t, err)
	}
	insert("before")
	_, err = db.Exec("BEGIN IMMEDIATE")
	require.NoError(t, err)
	out, err := exec.Command(bin, "delete_schema", "Contact", "--disable_prompts").CombinedOutput()
	require.Error(t, err, "%s", out)
	require.Contains(t, string(out), "database is locked")
	_, err = db.Exec("ROLLBACK")
	require.NoError(t, err)
	insert("after")
	// Normal codegen upgrades to head before it inspects the surviving graph.
	run("codegen")
	var names []string
	require.NoError(t, db.Select(&names, "SELECT name FROM contacts ORDER BY name"))
	require.Equal(t, []string{"after", "before"}, names)
	require.FileExists(t, path)
	typecheck()
}
