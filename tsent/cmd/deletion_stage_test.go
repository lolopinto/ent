package cmd

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/stretchr/testify/require"
)

func TestDeletionStageInputs(t *testing.T) {
	root, staged := t.TempDir(), t.TempDir()
	write := func(path, content string) {
		t.Helper()
		require.NoError(t, os.WriteFile(filepath.Join(root, path), []byte(content), 0644))
	}
	write(".git", "gitdir: elsewhere")
	write("tsconfig.json", "{}")
	write("live.db-wal", "data")
	require.NoError(t, os.MkdirAll(filepath.Join(root, "src/schema"), 0755))
	require.NoError(t, os.Mkdir(filepath.Join(root, "node_modules"), 0755))
	write("src/schema/user.ts", "old")
	cfg, err := codegen.NewConfig(filepath.Join(root, "src/schema"), "")
	require.NoError(t, err)
	before, err := snapshotProject(root, staged)
	require.NoError(t, err)
	require.FileExists(t, filepath.Join(staged, "src/schema/user.ts"))
	require.NoFileExists(t, filepath.Join(staged, ".git"))
	require.NoFileExists(t, filepath.Join(staged, "live.db-wal"))
	target, err := os.Readlink(filepath.Join(staged, "node_modules"))
	require.NoError(t, err)
	require.Equal(t, filepath.Join(root, "node_modules"), target)
	validated, err := snapshotProject(staged, "")
	require.NoError(t, err)
	s := &deletionStage{cfg: cfg.ForStaging(staged), root: root, before: before, validated: validated}
	require.Equal(t, filepath.Join(staged, "src/schema"), s.cfg.GetRootPathToConfigs())
	require.NoError(t, s.verify())
	name := filepath.Join(root, "src/schema/user.ts")
	require.NoError(t, s.checkDestination(name))
	write("src/schema/user.ts", "new")
	require.ErrorContains(t, s.verify(), "changed")
	require.ErrorContains(t, s.publish(&schemaDeletion{cfg: cfg, editable: []string{name}}), "changed during migration")
	got, err := os.ReadFile(name)
	require.NoError(t, err)
	require.Equal(t, "new", string(got))
	write("src/schema/user.ts", "old")
	require.NoError(t, os.WriteFile(filepath.Join(staged, "src/schema/user.ts"), []byte("new"), 0644))
	require.ErrorContains(t, s.verify(), "changed")
}

func TestRelocateCustomSchema(t *testing.T) {
	path := filepath.Join(t.TempDir(), "custom_schema.json")
	require.NoError(t, os.WriteFile(path, []byte(`{"classes":{"Viewer":{"path":"/tmp/copy/src/viewer.ts"}},"files":{"/tmp/copy/src/viewer.ts":{}}}`), 0644))
	require.NoError(t, relocateCustomSchema(path, "/tmp/copy", "/project"))
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	require.JSONEq(t, `{"classes":{"Viewer":{"path":"/project/src/viewer.ts"}},"files":{"/project/src/viewer.ts":{}}}`, string(b))
}
