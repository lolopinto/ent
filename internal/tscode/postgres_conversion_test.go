package tscode

import (
	"os"
	"path/filepath"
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
				{Name: "scheduled", Type: &input.FieldType{DBType: input.Date}},
				{Name: "labels", Type: &input.FieldType{DBType: input.List, ListElemType: &input.FieldType{DBType: input.String}}, DisableUserEditable: true},
				{Name: "day", Type: &input.FieldType{DBType: input.Date}, ServerDefault: &date},
				{Name: "tags", Type: &input.FieldType{DBType: input.List, ListElemType: &input.FieldType{DBType: input.String}}, ServerDefault: &tags},
				{Name: "meta", Type: &input.FieldType{DBType: input.JSONB, Type: "ItemMeta", GraphQLType: "ItemMeta", SubFields: []*input.Field{
					{Name: "label", Type: &input.FieldType{DBType: input.String}},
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
			require.Regexp(t, "data[.]"+name+" === undefined [?] data[.]"+name+" : (entConvert|convert)", generated("item_base.ts"))
		})
	}
	t.Run("List", func(t *testing.T) {
		types := generated("types.ts")
		require.Contains(t, types, "export function convertList(")
		require.NotRegexp(t, `import\s*\{\s*convertList\s*\}`, types)
	})
}
