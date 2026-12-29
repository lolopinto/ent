package tscode

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/ent"
	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/require"
)

func TestRelativeEditInputCopyOnWrite(t *testing.T) {
	useSQLiteForCodegen(t)
	root := t.TempDir()
	s, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, &input.Schema{
		Nodes: map[string]*input.Node{"Account": {
			Fields: []*input.Field{
				{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
				{Name: "balance", Type: &input.FieldType{DBType: input.Int}},
				{Name: "points", Type: &input.FieldType{DBType: input.BigInt}, Nullable: true},
				{Name: "memo", Type: &input.FieldType{DBType: input.String}, Nullable: true},
			},
			Actions: []*input.Action{{Operation: ent.EditAction}},
		}},
	}, base.TypeScript)
	require.NoError(t, err)
	dir := filepath.Join(root, "src/schema")
	processor, err := codegen.NewTestCodegenProcessor(dir, s, &codegen.CodegenConfig{})
	require.NoError(t, err)
	require.NoError(t, processor.Run([]codegen.Step{new(Step)}, "", codegen.DisablePrompts(), codegen.DisableFormat(), codegen.FromTest()))
	require.NoError(t, os.MkdirAll(dir, 0755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "account.ts"), []byte("export default {fields: {}};"), 0644))

	checkGeneratedTypes(t, root, "account/actions/edit_account_action_base.ts", true)
	cmd := exec.Command("node", "-r", "ts-node/register/transpile-only", "-e", `
    const assert = require("node:assert/strict");
    require("tsconfig-paths").register({baseUrl: process.cwd(), paths: {
      "@snowtop/ent": ["src/index.ts"], "@snowtop/ent/*": ["src/*"], "src/*": [process.argv[1]+"/src/*"],
    }});
    const {IDViewer} = require("@snowtop/ent");
    const {Account} = require("src/ent/internal");
    const {EditAccountActionBase} = require("src/ent/generated/account/actions/edit_account_action_base");
    const viewer = new IDViewer("owner");
    function build(input, balance = 100) {
      const account = new Account(viewer, {id: "account", balance, points: 5n, memo: null});
      return EditAccountActionBase.create(viewer, account, input).getInput();
    }

    for (const input of [{memo: "only"}, {balance: 0, points: 0n}, {points: null}]) {
      assert.equal(build(Object.freeze(input)), input);
    }
    const input = Object.freeze({balance: {subtract: 30}, points: {add: 1n}, memo: "both"});
    assert.deepEqual(build(input), {balance: 70, points: 6n, memo: "both"});
    assert.deepEqual(build(input, 80), {balance: 50, points: 6n, memo: "both"});
    assert.deepEqual(build({balance: 0, points: {add: 2n}}), {balance: 0, points: 7n});
  `, root)
	cmd.Dir = "../../ts"
	out, err := cmd.CombinedOutput()
	require.NoError(t, err, "%s", out)
}

func TestGeneratedActionTransactionScope(t *testing.T) {
	useSQLiteForCodegen(t)
	root := t.TempDir()
	s, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, &input.Schema{
		Nodes: map[string]*input.Node{"Account": {
			Fields: []*input.Field{
				{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
				{Name: "balance", Type: &input.FieldType{DBType: input.Int}},
			},
			Actions: []*input.Action{
				{Operation: ent.CreateAction},
				{Operation: ent.EditAction, HideFromGraphQL: true, TransactionScope: "serializable"},
			},
		}},
	}, base.TypeScript)
	require.NoError(t, err)
	processor, err := codegen.NewTestCodegenProcessor(filepath.Join(root, "src/schema"), s, &codegen.CodegenConfig{})
	require.NoError(t, err)
	require.NoError(t, processor.Run([]codegen.Step{new(Step)}, "", codegen.DisablePrompts(), codegen.DisableFormat(), codegen.FromTest()))

	read := func(file string) string {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(root, "src/ent/generated/account/actions", file))
		require.NoError(t, err)
		return string(b)
	}
	require.NotContains(t, read("create_account_action_base.ts"), "requiresTransactionScope")
	edit := read("edit_account_action_base.ts")
	require.Contains(t, edit, "requiresTransactionScope()")
	require.Contains(t, edit, `return "serializable" as const`)
}
