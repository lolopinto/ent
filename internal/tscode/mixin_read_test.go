package tscode

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/require"
)

func TestEntityOwnsOverriddenMixinReads(t *testing.T) {
	root := t.TempDir()
	stringField := func(name, pattern string) *input.Field {
		return &input.Field{Name: name, Type: &input.FieldType{DBType: input.String}, PatternName: pattern}
	}
	yes := true
	s, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, &input.Schema{
		Patterns: map[string]*input.Pattern{"contact": {Name: "contact", Fields: []*input.Field{
			stringField("nickname", ""), stringField("handle", ""), stringField("label", ""),
		}}},
		Nodes: map[string]*input.Node{"Profile": {
			Fields: []*input.Field{
				{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
				stringField("nickname", "contact"), stringField("handle", "contact"), stringField("label", "contact"),
			},
			Patterns:       []string{"contact"},
			FieldOverrides: map[string]*input.FieldOverride{"nickname": {Nullable: &yes}, "handle": {StorageKey: "public_handle"}},
		}},
	}, base.TypeScript)
	require.NoError(t, err)
	processor, err := codegen.NewTestCodegenProcessor(filepath.Join(root, "src/schema"), s, &codegen.CodegenConfig{})
	require.NoError(t, err)
	require.NoError(t, processor.Run([]codegen.Step{new(Step)}, "", codegen.DisablePrompts(), codegen.DisableFormat(), codegen.FromTest()))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "src/schema"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(root, "src/schema/profile.ts"), []byte("export default {};"), 0644))
	cmd := exec.Command("node", "-r", "ts-node/register/transpile-only", "-e", `
		const assert = require("node:assert/strict");
		const {test} = require("node:test");
		require("tsconfig-paths").register({baseUrl: process.cwd(), paths: {
			"@snowtop/ent": ["src/index.ts"], "@snowtop/ent/*": ["src/*"], "src/*": [process.argv[1]+"/src/*"],
		}});
		const {Profile} = require("src/ent/internal");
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
