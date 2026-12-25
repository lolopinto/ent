package cmd

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lolopinto/ent/internal/util"
	"github.com/stretchr/testify/require"
)

func TestGetCommandInfoDefaultsToNodeLauncher(t *testing.T) {
	dir := t.TempDir()

	info, err := GetCommandInfo(dir, false)
	require.NoError(t, err)
	require.Equal(t, "ts-node-script", info.Name)
	require.Equal(t, "node", info.Runtime)

	scriptPath := util.GetPathToScript("scripts/custom_graphql.ts", dir, false, info.Runtime)
	require.True(t, strings.Contains(scriptPath, "node_modules"))
	require.True(t, strings.HasSuffix(scriptPath, filepath.Join("scripts", "custom_graphql.js")))
}

func TestGetCommandInfoUsesBunRuntimeFromConfig(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.yml"), []byte("runtime: bun\npostgresDriver: pg\n"), 0o644))

	info, err := GetCommandInfo(dir, false)
	require.NoError(t, err)
	require.Equal(t, "bun", info.Name)
	require.Equal(t, "bun", info.Runtime)
	require.Contains(t, info.Env, "ENT_RUNTIME=bun")
	require.Contains(t, info.Env, "ENT_POSTGRES_DRIVER=pg")

	scriptPath := util.GetPathToScript("scripts/custom_graphql.ts", dir, false, info.Runtime)
	require.True(t, strings.Contains(scriptPath, "node_modules"))
	require.True(t, strings.HasSuffix(scriptPath, filepath.Join("scripts", "custom_graphql.js")))
}

func TestGetPathToScriptUsesLocalSourcesWhenRequested(t *testing.T) {
	t.Setenv("LOCAL_SCRIPT_PATH", "true")

	scriptPath := util.GetPathToScript("scripts/custom_graphql.ts", t.TempDir(), false, "bun")
	require.True(t, strings.HasSuffix(scriptPath, filepath.Join("ts", "src", "scripts", "custom_graphql.ts")))
}

func TestGetPathToScriptUsesInstalledScriptsForRepoBunProjects(t *testing.T) {
	scriptPath := util.GetPathToScript("scripts/custom_graphql.ts", filepath.Join(util.GetAbsolutePath("../../"), "examples", "simple"), false, "bun")
	require.True(t, strings.Contains(scriptPath, "node_modules"))
	require.True(t, strings.HasSuffix(scriptPath, filepath.Join("scripts", "custom_graphql.js")))
}

func TestGetCommandInfoFromEntConfig(t *testing.T) {
	dir := t.TempDir()
	ts, err := filepath.Abs("../../ts")
	require.NoError(t, err)
	t.Setenv("LOCAL_SCRIPT_PATH", "true")
	t.Setenv("PATH", filepath.Join(ts, "node_modules/.bin")+string(os.PathListSeparator)+os.Getenv("PATH"))
	require.NoError(t, os.Symlink(filepath.Join(ts, "node_modules"), filepath.Join(dir, "node_modules")))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "src"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "tsconfig.json"), []byte(`{"compilerOptions":{"module":"commonjs","target":"es2020","esModuleInterop":true}}`), 0644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.yml"), []byte("runtime: node\npostgresDriver: pg\n"), 0644))
	file := filepath.Join(dir, "src/ent.config.ts")
	require.NoError(t, os.WriteFile(filepath.Join(dir, "src/target.ts"), []byte("export const runtime = 'bun' as const;"), 0644))
	require.NoError(t, os.WriteFile(file, []byte(`import { runtime } from "./target";
export default { runtime, postgresDriver: "bun" };`), 0644))

	info, err := GetCommandInfo(dir, false)
	require.NoError(t, err)
	require.Equal(t, "bun", info.Name)
	require.Contains(t, info.Env, "ENT_POSTGRES_DRIVER=bun")

	t.Setenv("ENT_RUNTIME", "node")
	t.Setenv("ENT_POSTGRES_DRIVER", "pg")
	info, err = GetCommandInfo(dir, false)
	require.NoError(t, err)
	require.Equal(t, "node", info.Runtime)
	require.Contains(t, info.Env, "ENT_POSTGRES_DRIVER=pg")
	require.NoError(t, os.WriteFile(file, []byte(`export default { runtime: "invalid" };`), 0644))
	_, err = GetCommandInfo(dir, false)
	require.ErrorContains(t, err, "invalid runtime")
}

func TestGetCommandInfoEnvOverridesConfig(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.yml"), []byte("runtime: bun\npostgresDriver: bun\n"), 0o644))

	t.Setenv("ENT_RUNTIME", "node")
	t.Setenv("ENT_POSTGRES_DRIVER", "pg")

	info, err := GetCommandInfo(dir, false)
	require.NoError(t, err)
	require.Equal(t, "ts-node-script", info.Name)
	require.Equal(t, "node", info.Runtime)
	require.Contains(t, info.Env, "ENT_RUNTIME=node")
	require.Contains(t, info.Env, "ENT_POSTGRES_DRIVER=pg")
}

func TestGetCommandInfoRejectsInvalidEnvRuntime(t *testing.T) {
	t.Setenv("ENT_RUNTIME", "deno")

	_, err := GetCommandInfo(t.TempDir(), false)
	require.EqualError(t, err, "invalid runtime \"deno\". valid values: node, bun")
}

func TestGetCommandInfoRejectsInvalidConfigDriver(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.yml"), []byte("postgresDriver: jdbc\n"), 0o644))

	_, err := GetCommandInfo(dir, false)
	require.EqualError(t, err, "invalid postgresDriver \"jdbc\". valid values: pg, bun")
}
