package cmd

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestMigrateImports(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	t.Setenv("LOCAL_SCRIPT_PATH", "true")
	t.Setenv("ENT_RUNTIME", "node")
	t.Setenv("ENT_POSTGRES_DRIVER", "pg")
	require.NoError(t, os.Mkdir(filepath.Join(dir, "src"), 0755))
	const source = "import 'src/user';\nthrow new Error('must not run during migration');\n"
	for name, contents := range map[string]string{
		"package.json":      "{}",
		"src/ent.config.ts": source,
		"src/user.ts":       "export class User {}",
	} {
		require.NoError(t, os.WriteFile(name, []byte(contents), 0644))
	}
	cmd, _, err := rootCmd.Find([]string{"migrate", "imports"})
	require.NoError(t, err)
	require.Same(t, migrateImportsCmd, cmd)
	var out bytes.Buffer
	cmd.SetOut(&out)
	t.Cleanup(func() {
		cmd.SetOut(nil)
		cmd.Flags().Set("relative", "false")
		cmd.Flags().Set("dry-run", "false")
	})
	require.NoError(t, cmd.ParseFlags([]string{"--dry-run", "--relative"}))
	require.NoError(t, cmd.RunE(cmd, nil))
	require.Contains(t, out.String(), "Would update src/ent.config.ts")
	data, err := os.ReadFile("src/ent.config.ts")
	require.NoError(t, err)
	require.Equal(t, source, string(data))

	require.NoError(t, cmd.Flags().Set("dry-run", "false"))
	require.NoError(t, cmd.RunE(cmd, nil))
	data, err = os.ReadFile("src/ent.config.ts")
	require.NoError(t, err)
	require.Contains(t, string(data), "import './user.js'")
}
