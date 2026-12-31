package graphql

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/stretchr/testify/require"
)

func TestBunResolverExportNames(t *testing.T) {
	t.Setenv("ENT_RUNTIME", "bun")
	t.Setenv("ENT_POSTGRES_DRIVER", "pg")
	root := t.TempDir()
	cfg := getConfig(t, root)
	localDir := filepath.Join(root, "src/graphql/resolvers")
	require.NoError(t, os.MkdirAll(localDir, 0755))
	require.NoError(t, os.WriteFile(filepath.Join(localDir, "local_type.ts"), nil, 0644))
	path := func(name string) string {
		return filepath.Join(root, "src/graphql/generated/resolvers", name+".ts")
	}
	s := &gqlSchema{
		enums: map[string]*gqlEnum{"Status": {}},
		otherObjects: map[string]*gqlNode{
			"EmployeePTOSettings": {
				FilePath: path("employee_pto_settings_type"),
				ObjData: &gqlobjectData{
					Node: "EmployeePTOSettings",
					GQLNodes: []*objectType{
						{Node: "Detail", Type: "DetailType"},
						{Node: "EmployeePTOSettings", Type: "EmployeePTOSettingsType", Exported: true},
					},
				},
			},
		},
		customQueries: []*gqlNode{{
			FilePath: path("active_pto_query_type"),
			ObjData: &gqlobjectData{
				FieldConfig: &fieldConfig{Name: "ActivePTOQueryType", Exported: true},
			},
			connections: []*gqlConnection{{
				FilePath: path("employee_pto_connection_type"),
				ConnType: "EmployeePTOConnectionType",
			}},
		}},
		rootQueries: []*rootQuery{{
			FilePath:    path("pto_request_query_type"),
			FieldConfig: &fieldConfig{Name: "PTORequestQueryType", Exported: true},
		}},
	}
	lines, err := getSortedLines(s, cfg)
	require.NoError(t, err)
	require.Equal(t, []resolverExportLine{
		{Path: "src/graphql/generated/resolvers/enums_type"},
		{Path: "src/graphql/generated/resolvers/employee_pto_settings_type", Export: "EmployeePTOSettingsType"},
		{Path: "src/graphql/generated/resolvers/employee_pto_connection_type", Export: "EmployeePTOConnectionType"},
		{Path: "src/graphql/generated/resolvers/active_pto_query_type", Export: "ActivePTOQueryType"},
		{Path: "src/graphql/generated/resolvers/pto_request_query_type", Export: "PTORequestQueryType"},
		{Path: "src/graphql/resolvers/local_type"},
	}, lines)

	t.Setenv("ENT_RUNTIME", "node")
	nodeLines, err := getSortedLines(s, getConfig(t, root))
	require.NoError(t, err)
	require.Len(t, nodeLines, len(lines))
	for i, line := range nodeLines {
		require.Equal(t, resolverExportLine{Path: lines[i].Path}, line)
	}
}

func TestSearchForFilesIncludesEntIndexAndSkipsTopLevelEntFiles(t *testing.T) {
	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	require.NoError(t, err)
	defer os.RemoveAll(dirPath)

	require.NoError(t, os.MkdirAll(filepath.Join(dirPath, "src", "schema"), os.ModePerm))
	require.NoError(t, os.MkdirAll(filepath.Join(dirPath, "src", "ent"), os.ModePerm))
	require.NoError(t, os.MkdirAll(filepath.Join(dirPath, "src", "graphql", "resolvers"), os.ModePerm))
	require.NoError(
		t,
		os.WriteFile(
			filepath.Join(dirPath, "src", "ent", "index.ts"),
			[]byte(`export * from "./user";`),
			0644,
		),
	)
	require.NoError(
		t,
		os.WriteFile(
			filepath.Join(dirPath, "src", "ent", "user.ts"),
			[]byte(`@gqlField()`),
			0644,
		),
	)
	require.NoError(
		t,
		os.WriteFile(
			filepath.Join(dirPath, "src", "graphql", "resolvers", "custom.ts"),
			[]byte(`@gqlObjectType()`),
			0644,
		),
	)

	files := searchForFiles(&codegen.Processor{
		Schema: &schema.Schema{
			Nodes: schema.NodeMapInfo{
				"user": {
					NodeData: &schema.NodeData{
						PackageName: "user",
					},
				},
			},
		},
		Config: getConfig(t, dirPath),
	})

	require.Contains(t, files, "src/ent/index.ts")
	require.NotContains(t, files, "src/ent/user.ts")
	require.Contains(t, files, "src/graphql/resolvers/custom.ts")
}
