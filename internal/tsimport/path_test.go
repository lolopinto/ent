package tsimport

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type pathTestCase struct {
	filePath   string
	importPath string
	expResult  string
}

func TestImportPath(t *testing.T) {
	tests := map[string]pathTestCase{
		"internal from ent": {
			filePath:   "src/ent/user.ts",
			importPath: "src/ent/internal",
			expResult:  "./internal.js",
		},
		"ent from internal": {
			filePath:   "src/ent/internal.ts",
			importPath: "src/ent/user",
			expResult:  "./user.js",
		},
		"generated ent from internal": {
			filePath:   "src/ent/internal.ts",
			importPath: "src/ent/generated/user_base",
			expResult:  "./generated/user_base.js",
		},
		"schema from generated": {
			filePath:   "src/ent/generated/user_base.ts",
			importPath: "src/schema/user",
			expResult:  "../../schema/user.js",
		},
		"internal from super nested": {
			filePath:   "src/ent/user/query/user_to_fun_events_query.ts",
			importPath: "src/ent/internal",
			expResult:  "../../internal.js",
		},
		"ent root from action builder": {
			filePath:   "src/ent/user/actions/user_builder.ts",
			importPath: "src/ent/",
			expResult:  "../../index.js",
		},
		"ent root from generated action": {
			filePath:   "src/ent/user/actions/generated/confirm_edit_email_address_action_base.ts",
			importPath: "src/ent/",
			expResult:  "../../../index.js",
		},
		"action base from action": {
			filePath:   "src/ent/user/actions/create_user_action.ts",
			importPath: "src/ent/user/actions/generated/create_user_action_base",
			expResult:  "./generated/create_user_action_base.js",
		},
		"one action from another": {
			filePath:   "src/ent/user/actions/create_user_action.ts",
			importPath: "src/ent/contact/actions/create_contact_action",
			expResult:  "../../contact/actions/create_contact_action.js",
		},
		"ent from graphql": {
			filePath:   "src/graphql/generated/resolvers/user_type.ts",
			importPath: "src/ent/",
			expResult:  "../../../ent/index.js",
		},
		"graphql internal from graphql": {
			filePath:   "src/graphql/generated/resolvers/user_type.ts",
			importPath: "src/graphql/resolvers/internal",
			expResult:  "../../resolvers/internal.js",
		},
		"directory root from nested path in dir": {
			filePath:   "src/ent/user/actions/create_user_action.ts",
			importPath: "src/ent/user/",
			expResult:  "../index.js",
		},
		"file which could be directly from nested path in dir": {
			filePath:   "src/ent/user/actions/create_user_action.ts",
			importPath: "src/ent/user",
			expResult:  "../../user.js",
		},
	}

	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			res, err := getImportPath(&testCfg{}, tt.filePath, tt.importPath)
			require.NoError(t, err)
			assert.Equal(t, tt.expResult, res)
		})
	}
}

func TestNewLocalGraphQLInputEntImportPath(t *testing.T) {
	ip := NewLocalGraphQLInputEntImportPath("UserAuthJWT")
	assert.Equal(t, "UserAuthJWTInputType", ip.Import)
	assert.Equal(t, "src/graphql/generated/mutations/input/user_auth_jwt_input_type", ip.ImportPath)
}

type testCfg struct{}

func (cfg *testCfg) GetAbsPathToRoot() string {
	return "/home/code"
}

func (cfg *testCfg) DebugMode() bool {
	return false
}

func TestExplicitImportExtensions(t *testing.T) {
	cfg := &testCfg{}
	for spec, expected := range map[string]string{
		"src/ent/user":             "../../user.js",
		"#src/ent/user":            "../../user.js",
		"#src/ent/index":           "../../index.js",
		"#lib/other":               "#lib/other",
		"src/ent/user/":            "../index.js",
		"src/ent/edge/custom.edge": "../../edge/custom.edge.js",
		"src/ent.config.ts":        "../../../ent.config.js",
		"src/ent/":                 "../../index.js",
		"./internal":               "./internal.js",
		"../":                      "../index.js",
		".":                        "./index.js",
		"./file.js":                "./file.js",
		"./file.mts":               "./file.mjs",
		"../file.cts":              "../file.cjs",
		"graphql":                  "graphql",
		"@snowtop/ent/schema":      "@snowtop/ent/schema",
		"@snowtop/ent/core/db.js":  "@snowtop/ent/core/db.js",
	} {
		got, err := getImportPath(cfg, "src/ent/user/actions/create_user_action.ts", spec)
		require.NoError(t, err)
		assert.Equal(t, expected, got, spec)
	}
}

type projectConfig struct {
	testCfg
	root string
}

func (c projectConfig) GetAbsPathToRoot() string { return c.root }

func TestLocalImportResolution(t *testing.T) {
	root := t.TempDir()
	cfg := &projectConfig{root: root}
	for _, name := range []string{"src/global_augment/index.ts", "src/ent/user.ts", "src/ent/user/index.ts", "src/ent/no_barrel/actions/create.ts"} {
		file := filepath.Join(root, name)
		require.NoError(t, os.MkdirAll(filepath.Dir(file), 0755))
		require.NoError(t, os.WriteFile(file, nil, 0644))
	}
	outside := filepath.Join(root, "src-other", "scalar")
	for input, want := range map[string]string{
		"src/global_augment":                            "../global_augment/index.js",
		"#src/global_augment":                           "../global_augment/index.js",
		"../global_augment":                             "../global_augment/index.js",
		"src/ent/user":                                  "./user.js",
		"src/ent/user/":                                 "./user/index.js",
		"src/ent/no_barrel":                             "./no_barrel.js",
		filepath.Join(root, "src", "global_augment"):    "../global_augment/index.js",
		filepath.Join(root, "src", "graphql", "slug"):   "../graphql/slug.js",
		filepath.Join(root, "src", "ent", "user.ts"):    "./user.js",
		filepath.Join(root, "src", "ent", "user") + "/": "./user/index.js",
		outside: outside,
	} {
		got, err := getImportPath(cfg, "src/ent/internal.ts", input)
		require.NoError(t, err)
		assert.Equal(t, want, got, input)
	}
}

func TestAbsoluteImportThroughSymlink(t *testing.T) {
	root := t.TempDir()
	link := filepath.Join(t.TempDir(), "app")
	require.NoError(t, os.MkdirAll(filepath.Join(root, "src", "graphql"), 0755))
	require.NoError(t, os.Symlink(root, link))
	got, err := getImportPath(&projectConfig{root: root}, "src/ent/internal.ts", filepath.Join(link, "src/graphql/slug"))
	require.NoError(t, err)
	require.Equal(t, "../graphql/slug.js", got)
}
