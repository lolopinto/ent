package graphql

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/stretchr/testify/require"
)

func TestWriteGraphQLExplicitImports(t *testing.T) {
	for _, suffix := range []string{"", ".js"} {
		dir := t.TempDir()
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "src/schema"), 0755))
		if suffix != "" {
			require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.yml"), []byte("codegen:\n  explicitImportExtensions: true\n"), 0644))
		}
		cfg := getConfig(t, dir)
		file := filepath.Join(dir, "src/graphql/gen_schema.ts")
		require.NoError(t, writeSchemaFile(cfg, file, true))
		script, err := os.ReadFile(file)
		require.NoError(t, err)
		require.Contains(t, string(script), `import schema from "./generated/schema`+suffix+`";`)
		require.Contains(t, string(script), `import {printSchema} from "graphql";`)

		require.NoError(t, writeGQLResolversIndexFile(&codegen.Processor{Config: cfg}))
		index, err := os.ReadFile(filepath.Join(dir, "src/graphql/resolvers/index.ts"))
		require.NoError(t, err)
		require.Contains(t, string(index), `export * from "./internal`+suffix+`";`)
	}
}
