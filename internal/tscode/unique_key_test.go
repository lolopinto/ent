package tscode

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/require"
)

func TestGeneratedUniqueStructKey(t *testing.T) {
	root := t.TempDir()
	s, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, &input.Schema{
		Nodes: map[string]*input.Node{"Profile": {
			Fields: []*input.Field{
				{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
				{Name: "settings", Unique: true, StorageKey: "profile_key", Type: &input.FieldType{
					DBType: input.JSONB, Type: "ProfileKey", GraphQLType: "ProfileKey",
					SubFields: []*input.Field{{Name: "fullName", Type: &input.FieldType{DBType: input.String}}},
				}},
			},
		}},
	}, base.TypeScript)
	require.NoError(t, err)
	processor, err := codegen.NewTestCodegenProcessor(filepath.Join(root, "src/schema"), s, &codegen.CodegenConfig{})
	require.NoError(t, err)
	require.NoError(t, processor.Run([]codegen.Step{new(Step)}, "", codegen.DisablePrompts(), codegen.DisableFormat(), codegen.FromTest()))
	b, err := os.ReadFile(filepath.Join(root, "src/ent/generated/profile_base.ts"))
	require.NoError(t, err)
	// Entity, throwing, ID and raw lookups all need schema metadata for encoding.
	require.Equal(t, 4, strings.Count(string(b), `getField("settings")`))
	require.NotContains(t, string(b), ".load(settings)")
	// Keep schema field initialization out of the return expression for Biome.
	require.Regexp(t, `(?m)^\s*ProfileBase\.schemaFields = getFields\(schema\);\s+return ProfileBase\.schemaFields;`, string(b))
}
