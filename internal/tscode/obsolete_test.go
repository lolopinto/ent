package tscode

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/schema/testhelper"
	"github.com/stretchr/testify/require"
)

func TestEditableFileOwnership(t *testing.T) {
	root := t.TempDir()
	cfg, err := codegen.NewTestConfig(filepath.Join(root, "src/schema"), "", &codegen.CodegenConfig{})
	require.NoError(t, err)
	user := testhelper.GetCodeWithSchema(`
		import { EntSchema, StringType } from "{schema}";
		export default new EntSchema({ fields: { name: StringType() } });
	`)
	contact := testhelper.GetCodeWithSchema(`
		import { EntSchema, UUIDType, ActionOperation } from "{schema}";
		export default new EntSchema({
			fields: { userID: UUIDType({ foreignKey: { schema: "User", column: "id" } }) },
			patterns: [{ name: "feedback", fields: {}, edges: [{
				name: "likers", schemaName: "User", edgeConstName: "ObjectToLikers",
				inverseEdge: { name: "likes", edgeConstName: "UserToLikes" },
			}]}],
			actions: [{ operation: ActionOperation.Create }],
		});
	`)
	before := testhelper.ParseSchemaForTest(t, map[string]string{"user.ts": user, "contact.ts": contact})
	after := testhelper.ParseSchemaForTest(t, map[string]string{"user.ts": user})
	paths := ObsoleteEditableFiles(cfg, before, after)
	require.Contains(t, paths, filepath.Join(root, "src/ent/patterns/query/object_to_likers_query.ts"))
	require.Contains(t, paths, filepath.Join(root, "src/ent/user/query/user_to_contacts_query.ts"))
	require.Contains(t, paths, filepath.Join(root, "src/ent/contact/actions/create_contact_action.ts"))
	require.NotContains(t, paths, filepath.Join(root, "src/ent/user.ts"))
	require.Empty(t, ObsoleteEditableFiles(cfg, before, before))
	// Every claimed path must actually be produced by the generator.
	require.NoError(t, new(Step).ProcessData(codegen.NewFullProcessor(cfg, before)))
	for _, path := range paths {
		require.FileExists(t, path)
	}
	require.NoError(t, os.WriteFile(filepath.Join(root, "src/ent/user.ts"), []byte("custom logic"), 0644))
	require.NoError(t, new(Step).ProcessData(codegen.NewFullProcessor(cfg, after)))
	got, err := os.ReadFile(filepath.Join(root, "src/ent/user.ts"))
	require.NoError(t, err)
	require.Equal(t, "custom logic", string(got))
}
