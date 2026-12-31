package graphql

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/stretchr/testify/require"
)

func TestRemoveObsoleteMutationRoot(t *testing.T) {
	dir := t.TempDir()
	processor, err := codegen.NewTestCodegenProcessor(filepath.Join(dir, "src/schema"), &schema.Schema{}, &codegen.CodegenConfig{})
	require.NoError(t, err)
	root := getMutationFilePath(processor.Config)
	require.NoError(t, os.MkdirAll(filepath.Dir(root), 0755))
	require.NoError(t, os.WriteFile(root, []byte("stale mutation imports"), 0644))
	s := &gqlSchema{customData: &CustomData{}}
	step := new(TSStep)

	// detect_dangling only asks for the expected files.
	processor.Config.SetDummyWrite(true)
	require.NoError(t, step.writeBaseFiles(processor, s))
	require.FileExists(t, root)
	processor.Config.SetDummyWrite(false)
	require.NoError(t, step.writeBaseFiles(processor, s))
	require.NoFileExists(t, root)

	require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.yml"), []byte("codegen:\n  userOverridenFiles: [src/graphql/generated/mutations/mutation_type.ts]\n"), 0644))
	processor.Config = getConfig(t, dir)
	require.NoError(t, os.WriteFile(root, []byte("custom mutation root"), 0644))
	require.NoError(t, step.writeBaseFiles(processor, s))
	require.FileExists(t, root)
}

func TestWriteGraphQLExplicitImports(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "src/schema"), 0755))
	cfg := getConfig(t, dir)
	file := filepath.Join(dir, "src/graphql/gen_schema.ts")
	require.NoError(t, writeSchemaFile(cfg, file, true))
	script, err := os.ReadFile(file)
	require.NoError(t, err)
	require.Contains(t, string(script), `import schema from "./generated/schema.js";`)
	require.Contains(t, string(script), `import {printSchema} from "graphql";`)

	require.NoError(t, writeGQLResolversIndexFile(&codegen.Processor{Config: cfg}))
	index, err := os.ReadFile(filepath.Join(dir, "src/graphql/resolvers/index.ts"))
	require.NoError(t, err)
	require.Contains(t, string(index), `export * from "./internal.js";`)
}
