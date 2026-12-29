package cmd

import (
	"os"
	"os/exec"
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
	require.Equal(t, "node", info.Name)
	require.Equal(t, "node", info.Runtime)

	scriptPath := util.GetPathToScript("scripts/custom_graphql.ts", dir, false, info.Runtime)
	require.True(t, strings.Contains(scriptPath, "node_modules"))
	require.True(t, strings.HasSuffix(scriptPath, filepath.Join("scripts", "custom_graphql.js")))
}

func TestMigrationCommandInfoBunOnly(t *testing.T) {
	dir := t.TempDir()
	// Test launcher selection even on builders without Bun installed.
	executable, err := os.Executable()
	require.NoError(t, err)
	require.NoError(t, os.Symlink(executable, filepath.Join(dir, "bun")))
	t.Setenv("PATH", dir)
	t.Setenv("ENT_RUNTIME", "")
	require.NoError(t, os.Unsetenv("ENT_RUNTIME"))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.config.ts"), []byte(`throw Error("must not load"); export default { runtime: "bun" };`), 0o644))
	info, err := MigrationCommandInfo(dir)
	require.NoError(t, err)
	require.Equal(t, "bun", info.Name)
	require.Contains(t, info.Env, "ENT_RUNTIME=bun")

	t.Run("environment overrides fallback", func(t *testing.T) {
		t.Setenv("ENT_RUNTIME", "node")
		info, err := MigrationCommandInfo(dir)
		require.NoError(t, err)
		require.Equal(t, "node", info.Name)
	})

	require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.yml"), []byte("runtime: node\n"), 0o644))
	info, err = MigrationCommandInfo(dir)
	require.NoError(t, err)
	require.Equal(t, "node", info.Name)

	t.Setenv("ENT_RUNTIME", "bun")
	info, err = MigrationCommandInfo(dir)
	require.NoError(t, err)
	require.Equal(t, "bun", info.Name)
}

func TestGetCommandInfoUsesBunRuntimeFromConfig(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "ent.yml"), []byte("runtime: bun\npostgresDriver: pg\n"), 0o644))

	info, err := GetCommandInfo(dir, false)
	require.NoError(t, err)
	require.Equal(t, "bun", info.Name)
	require.Equal(t, []string{"--conditions=development"}, info.Args)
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

	t.Run("Bun project with both launchers installed", func(t *testing.T) {
		if _, err := exec.LookPath("bun"); err != nil {
			t.Skip("Bun unavailable")
		}
		root := t.TempDir()
		require.NoError(t, os.Symlink(filepath.Join(ts, "node_modules"), filepath.Join(root, "node_modules")))
		require.NoError(t, os.WriteFile(filepath.Join(root, "ent.config.ts"), []byte(`export default { runtime: "bun" };`), 0644))
		info, err := GetCommandInfo(root, false)
		require.NoError(t, err)
		require.Equal(t, "bun", info.Name)

		require.NoError(t, os.WriteFile(filepath.Join(root, "package.json"), []byte(`{"type":"module"}`), 0644))
		require.NoError(t, os.WriteFile(filepath.Join(root, "tsconfig.json"), []byte(`{"compilerOptions":{"module":"Preserve","moduleResolution":"bundler"}}`), 0644))
		info, err = GetCommandInfo(root, false)
		require.NoError(t, err)
		require.Equal(t, "bun", info.Name)

		// A failed Node import must not silently switch a Node project to Bun.
		require.NoError(t, os.WriteFile(filepath.Join(root, "ent.config.ts"), []byte(`if (!process.versions.bun) throw Error("requires Bun"); export default { runtime: "bun" };`), 0644))
		t.Setenv("ENT_RUNTIME", "node")
		_, err = GetCommandInfo(root, false)
		require.ErrorContains(t, err, "ent.config.ts")
	})

	t.Run("Bun without Node", func(t *testing.T) {
		bun, err := exec.LookPath("bun")
		if err != nil {
			t.Skip("Bun unavailable")
		}
		bin := t.TempDir()
		require.NoError(t, os.Symlink(bun, filepath.Join(bin, "bun")))
		t.Setenv("PATH", bin)
		info, err := GetCommandInfo(dir, false)
		require.NoError(t, err)
		require.Equal(t, "bun", info.Name)
	})

	t.Setenv("ENT_RUNTIME", "node")
	t.Setenv("ENT_POSTGRES_DRIVER", "pg")
	info, err = GetCommandInfo(dir, false)
	require.NoError(t, err)
	require.Equal(t, "node", info.Runtime)
	require.Contains(t, info.Env, "ENT_POSTGRES_DRIVER=pg")

	t.Run("Node without Bun overrides an old Bun target", func(t *testing.T) {
		require.NoError(t, os.Unsetenv("ENT_RUNTIME"))
		require.NoError(t, os.Unsetenv("ENT_POSTGRES_DRIVER"))
		node, err := exec.LookPath("node")
		require.NoError(t, err)
		bin := t.TempDir()
		require.NoError(t, os.Symlink(node, filepath.Join(bin, "node")))
		t.Setenv("PATH", bin+string(os.PathListSeparator)+filepath.Join(dir, "node_modules/.bin"))
		_, err = exec.LookPath("bun")
		require.Error(t, err)
		require.NoError(t, os.WriteFile(file, []byte(`export default { runtime: "node" };`), 0644))
		runtime, driver, err := ProjectRuntime(dir, "bun", "bun")
		require.NoError(t, err)
		require.Equal(t, "node", string(runtime))
		require.Equal(t, "pg", string(driver))
	})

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
	require.Equal(t, "node", info.Name)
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

func TestGetCommandInfoSourceImports(t *testing.T) {
	t.Setenv("LOCAL_SCRIPT_PATH", "true")
	t.Setenv("ENABLE_SWC", "true")
	for _, kind := range []string{"module", "commonjs"} {
		t.Run(kind, func(t *testing.T) {
			dir := t.TempDir()
			require.NoError(t, os.MkdirAll(filepath.Join(dir, "src"), 0755))
			// Old build output must not take precedence over TypeScript.
			require.NoError(t, os.MkdirAll(filepath.Join(dir, "dist"), 0755))
			require.NoError(t, os.WriteFile(filepath.Join(dir, "dist/target.js"), []byte("throw Error('loaded stale dist')"), 0644))
			runtime := "export const runtime = 'node';"
			if kind == "module" {
				runtime = "export const runtime = await Promise.resolve('node');"
			}
			for name, contents := range map[string]string{
				"package.json":      `{"type":"` + kind + `","imports":{"#src/*":{"development":"./src/*.ts","default":"./dist/*.js"}}}`,
				"tsconfig.json":     `{"compilerOptions":{"module":"NodeNext","target":"ES2022"}}`,
				"src/target.ts":     runtime,
				"src/ent.config.ts": `import { runtime } from "#src/target"; export default { runtime, postgresDriver: "pg" };`,
			} {
				require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte(contents), 0644))
			}
			info, err := GetCommandInfo(dir, false)
			require.NoError(t, err)
			require.Equal(t, "node", info.Name)
			require.Equal(t, []string{"--conditions=development", "--import", util.GetPathToScript("scripts/register_tsx.mjs", dir, false, "node")}, info.Args)
			require.Contains(t, info.Env, "ENT_POSTGRES_DRIVER=pg")

			// A non-default value ensures we actually unwrapped the config
			// from the TS module in each format.
			require.NoError(t, os.WriteFile(filepath.Join(dir, "src/target.ts"), []byte("export const runtime = 'bun'"), 0644))
			info, err = GetCommandInfo(dir, false)
			require.NoError(t, err)
			require.Equal(t, "bun", info.Name)
		})
	}
}
