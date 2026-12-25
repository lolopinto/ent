package tscode

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/lolopinto/ent/ent"
	"github.com/lolopinto/ent/ent/config"
	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/require"
)

func TestPostgresPartialEntityAndEnumConverters(t *testing.T) {
	if config.GetDialect() != config.Postgres {
		t.Skip("PostgreSQL converters only")
	}
	root := t.TempDir()
	date, tags, meta := "2024-01-02", "{}", "{}"
	s, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, &input.Schema{
		Nodes: map[string]*input.Node{"Item": {
			Fields: []*input.Field{
				{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
				{Name: "custom", Type: &input.FieldType{DBType: input.Date}, Nullable: true, UserConvert: &input.UserConvertType{
					Path: "src/util/convert", Function: "customDate",
				}},
				{Name: "requiredCustom", Type: &input.FieldType{DBType: input.Date}, UserConvert: &input.UserConvertType{
					Path: "src/util/convert", Function: "customDate",
				}},
				{Name: "scheduled", Type: &input.FieldType{DBType: input.Date}},
				{Name: "labels", Type: &input.FieldType{DBType: input.List, ListElemType: &input.FieldType{DBType: input.String}}, DisableUserEditable: true},
				{Name: "day", Type: &input.FieldType{DBType: input.Date}, ServerDefault: &date},
				{Name: "tags", Type: &input.FieldType{DBType: input.List, ListElemType: &input.FieldType{DBType: input.String}}, ServerDefault: &tags},
				{Name: "meta", Type: &input.FieldType{DBType: input.JSONB, Type: "ItemMeta", GraphQLType: "ItemMeta", SubFields: []*input.Field{
					{Name: "label", Type: &input.FieldType{DBType: input.String}},
					{Name: "recorded", Type: &input.FieldType{DBType: input.Timestamp}, Nullable: true},
					{Name: "note", Type: &input.FieldType{DBType: input.String}, Nullable: true},
					{Name: "child", Type: &input.FieldType{DBType: input.JSONB, Type: "Child", GraphQLType: "Child", SubFields: []*input.Field{
						{Name: "fullName", Type: &input.FieldType{DBType: input.String}},
						{Name: "displayName", Type: &input.FieldType{DBType: input.String}, Nullable: true},
					}}},
					{Name: "detail", Nullable: true, Type: &input.FieldType{DBType: input.JSONB, Type: "Detail", GraphQLType: "Detail", SubFields: []*input.Field{
						{Name: "text", Type: &input.FieldType{DBType: input.String}},
					}}},
				}}, ServerDefault: &meta},
				{Name: "list", Type: &input.FieldType{DBType: input.StringEnum, Type: "List", GraphQLType: "List", Values: []string{"INBOX", "DONE"}}},
			},
			Actions: []*input.Action{{Operation: ent.CreateAction, OptionalFields: []string{"scheduled"}}},
		}},
	}, base.TypeScript)
	require.NoError(t, err)
	processor, err := codegen.NewTestCodegenProcessor(filepath.Join(root, "src/schema"), s, &codegen.CodegenConfig{})
	require.NoError(t, err)
	require.NoError(t, processor.Run([]codegen.Step{new(Step)}, "", codegen.DisablePrompts(), codegen.DisableFormat(), codegen.FromTest()))
	generated := func(file string) string {
		b, err := os.ReadFile(filepath.Join(root, "src/ent/generated", file))
		require.NoError(t, err)
		return string(b)
	}
	for _, name := range []string{"scheduled", "labels", "day", "tags", "meta"} {
		t.Run(name, func(t *testing.T) {
			require.Contains(t, generated("item_base.ts"), "readField(data."+name+", \""+name+"\", mode, ")
		})
	}
	t.Run("custom converter receives explicit null", func(t *testing.T) {
		require.NotContains(t, generated("item_base.ts"), "data.required_custom === undefined ? data.required_custom")
		require.Contains(t, generated("item_base.ts"), `readField(data.custom, "custom", mode, {nullable: true}, value => entConvertNullableDBDate(value), customDate)`)
	})
	t.Run("partial structs", func(t *testing.T) {
		cmd := exec.Command("node", "-r", "ts-node/register/transpile-only", "-e", `
			const assert = require("node:assert/strict");
			require("tsconfig-paths").register({ baseUrl: process.cwd(), paths: { "@snowtop/ent/*": ["src/*"] } });
			const { convertItemMeta } = require(process.argv[1]);
			const partial = { label: "older", child: { full_name: "Ada" } };
			// A mapped column has historically exposed an undefined TypeScript alias.
			assert.deepEqual(convertItemMeta(partial), {
				label: "older", child: { fullName: "Ada", displayName: undefined },
			});
			assert.throws(() => convertItemMeta({label: "bad"}), /child/);
			assert.throws(() => convertItemMeta({label: "bad", child: {}}), /full_name/);
			const recorded = "2026-01-01T02:00:00Z";
			assert.deepEqual(convertItemMeta({...partial, recorded}).recorded, new Date(recorded));
			assert.deepEqual(convertItemMeta('{"label":"old"}', "createPrivacy"), { label: "old" });
			assert.deepEqual(convertItemMeta({ child: null, detail: null }, "createPrivacy"), { child: null, detail: null });
		`, filepath.Join(root, "src/ent/generated/types.ts"))
		cmd.Dir = "../../ts"
		out, err := cmd.CombinedOutput()
		require.NoError(t, err, "%s", out)
	})
	t.Run("enum lists without strict null checks", func(t *testing.T) {
		checkGeneratedTypes(t, root, "types.ts", false)
	})
	t.Run("enum lists preserve null elements for field validation", func(t *testing.T) {
		cmd := exec.Command("node", "-r", "ts-node/register/transpile-only", "-e", `
			const assert = require("node:assert/strict");
			require("tsconfig-paths").register({ baseUrl: process.cwd(), paths: { "@snowtop/ent/*": ["src/*"] } });
			const {convertListList, convertNullableListList, convertList} = require(process.argv[1]);
			const {readField} = require("./src/core/convert");
			const values = ["INBOX", null, "DONE"];
			assert.deepEqual(convertListList(values), values);
			assert.deepEqual(convertNullableListList("{INBOX,NULL,DONE}"), values);
			assert.deepEqual(convertListList(["other"]), [convertList("other")]);
			assert.throws(() => readField(values, "tags", "load", {nullableContents: false}, convertListList), /required element/);
		`, filepath.Join(root, "src/ent/generated/types.ts"))
		cmd.Dir = "../../ts"
		out, err := cmd.CombinedOutput()
		require.NoError(t, err, "%s", out)
	})
	t.Run("List", func(t *testing.T) {
		types := generated("types.ts")
		require.Contains(t, types, "export function convertList(")
		require.NotRegexp(t, `import\s*\{\s*convertList\s*\}`, types)
	})
}

func TestStoredStructRead(t *testing.T) {
	// No name remapping is necessary here. Reading the shape and restoring
	// timestamp values must not depend on a renamed field or database dialect.
	for _, dialect := range config.GetAllDialects() {
		t.Run(string(dialect), func(t *testing.T) {
			root := t.TempDir()
			s, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, &input.Schema{
				Nodes: map[string]*input.Node{"Item": {
					Fields: []*input.Field{
						{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
						{Name: "details", Type: &input.FieldType{DBType: input.JSONB, Type: "Details", GraphQLType: "Details", SubFields: []*input.Field{
							{Name: "recorded", Type: &input.FieldType{DBType: input.Timestamptz}},
							{Name: "events", Nullable: true, Type: &input.FieldType{DBType: input.List, NullableContents: true, ListElemType: &input.FieldType{DBType: input.Timestamp}}},
							{Name: "day", Nullable: true, Type: &input.FieldType{DBType: input.Date}},
							{Name: "clock", Nullable: true, Type: &input.FieldType{DBType: input.Time}},
						}}},
					},
				}},
			}, base.TypeScript)
			require.NoError(t, err)
			defer config.ResetConfig(config.Get().DB)
			config.ResetConfig(&config.DBConfig{Dialect: string(dialect)})
			processor, err := codegen.NewTestCodegenProcessor(filepath.Join(root, "src/schema"), s, &codegen.CodegenConfig{})
			require.NoError(t, err)
			require.NoError(t, processor.Run([]codegen.Step{new(Step)}, "", codegen.DisablePrompts(), codegen.DisableFormat(), codegen.FromTest()))
			cmd := exec.Command("node", "-r", "ts-node/register/transpile-only", "-e", `
				const assert = require("node:assert/strict");
				require("tsconfig-paths").register({ baseUrl: process.cwd(), paths: { "@snowtop/ent/*": ["src/*"] } });
				const { convertDetails } = require(process.argv[1]);
				const recorded = "2026-01-01T02:00:00Z";
				assert.deepEqual(convertDetails(JSON.stringify({ recorded })), { recorded: new Date(recorded) });
				const value = { recorded, events: [recorded, null], day: "2026-01-01", clock: "02:00:00" };
				assert.deepEqual(convertDetails(value), { ...value, recorded: new Date(recorded), events: [new Date(recorded), null] });
				assert.equal(convertDetails({ recorded, events: null }).events, null);
				assert.throws(() => convertDetails({}), /recorded/);
				assert.deepEqual(convertDetails({}, "createPrivacy"), {});
			`, filepath.Join(root, "src/ent/generated/types.ts"))
			cmd.Dir = "../../ts"
			out, err := cmd.CombinedOutput()
			require.NoError(t, err, "%s", out)
		})
	}
}

// Check only the generated file with the consumer's compiler options. Ent
// source is resolved for types but has its own TypeScript configuration.
func checkGeneratedTypes(t *testing.T, root, name string, strict bool) {
	t.Helper()
	cmd := exec.Command("node", "-e", `
		const ts = require("typescript");
		const file = process.argv[1];
		const program = ts.createProgram([file], {
			strict: process.argv[2] === "true", noUnusedLocals: true,
			target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS,
			baseUrl: process.cwd(), paths: {
				"@snowtop/ent": ["src/index.ts"], "@snowtop/ent/*": ["src/*"], "src/*": [process.argv[3]+"/src/*"],
			},
		});
		const source = program.getSourceFile(file);
		if (!source) throw new Error("Missing generated file " + file);
		const errors = program.getSemanticDiagnostics(source);
		for (const d of errors) console.error("TS" + d.code, ts.flattenDiagnosticMessageText(d.messageText, "\n"));
		if (errors.length) process.exitCode = 1;
	`, filepath.Join(root, "src/ent/generated", name), strconv.FormatBool(strict), root)
	cmd.Dir = "../../ts"
	out, err := cmd.CombinedOutput()
	require.NoError(t, err, "%s", out)
}
