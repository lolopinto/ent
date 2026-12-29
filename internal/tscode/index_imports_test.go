package tscode

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/stretchr/testify/require"
)

func TestWriteEntIndexExplicitImports(t *testing.T) {
	for _, suffix := range []string{"", ".js"} {
		dir := t.TempDir()
		schema := filepath.Join(dir, "src/schema")
		require.NoError(t, os.MkdirAll(schema, 0755))
		if suffix != "" {
			require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.yml"), []byte("codegen:\n  explicitImportExtensions: true\n"), 0644))
		}
		cfg, err := codegen.NewConfig(schema, "")
		require.NoError(t, err)
		require.NoError(t, writeEntIndexFile(&codegen.Processor{Config: cfg}))
		index, err := os.ReadFile(filepath.Join(dir, "src/ent/index.ts"))
		require.NoError(t, err)
		require.Contains(t, string(index), `export * from "./internal`+suffix+`";`)
	}
}
