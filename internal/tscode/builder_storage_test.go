package tscode

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/stretchr/testify/require"
)

func TestBuilderAllocatesStorageOnFirstWrite(t *testing.T) {
	useSQLiteForCodegen(t)
	root := t.TempDir()
	s := privacySchema(t, false, false, true)
	processor, err := codegen.NewTestCodegenProcessor(filepath.Join(root, "src/schema"), s, &codegen.CodegenConfig{})
	require.NoError(t, err)
	require.NoError(t, processor.Run([]codegen.Step{new(Step)}, "", codegen.DisablePrompts(), codegen.DisableFormat(), codegen.FromTest()))

	b, err := os.ReadFile(filepath.Join(root, "src/ent/generated/user/actions/user_builder.ts"))
	require.NoError(t, err)
	builder := string(b)
	require.Contains(t, builder, "private m?: Map<string, any>;")
	require.Contains(t, builder, "return this.m?.get(k);")
	require.Regexp(t, `storeData\(k: string, v: any\) \{\s*this\.m \?\?= new Map\(\);\s*this\.m\.set\(k, v\);`, builder)
}
