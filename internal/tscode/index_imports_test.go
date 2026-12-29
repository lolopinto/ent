package tscode

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/stretchr/testify/require"
)

func TestWriteEntIndexExplicitImports(t *testing.T) {
	dir := t.TempDir()
	schema := filepath.Join(dir, "src/schema")
	require.NoError(t, os.MkdirAll(schema, 0755))
	cfg, err := codegen.NewConfig(schema, "")
	require.NoError(t, err)
	require.NoError(t, writeEntIndexFile(&codegen.Processor{Config: cfg}))
	index, err := os.ReadFile(filepath.Join(dir, "src/ent/index.ts"))
	require.NoError(t, err)
	require.Contains(t, string(index), `export * from "./internal.js";`)
}
