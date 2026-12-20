package codegen

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/build_info"
	"github.com/stretchr/testify/require"
)

func TestRuntimeTarget(t *testing.T) {
	root := t.TempDir()
	schema := filepath.Join(root, "src", "schema")
	require.NoError(t, os.MkdirAll(schema, 0755))
	require.NoError(t, os.WriteFile(filepath.Join(root, "ent.yml"), []byte("runtime: node\npostgresDriver: pg\n"), 0644))
	t.Setenv("CODEGEN_SIMULATE_PROD", "true")
	t.Setenv("ENT_RUNTIME", "node")
	t.Setenv("ENT_POSTGRES_DRIVER", "pg")
	a, err := NewConfig(schema, "test")
	require.NoError(t, err)
	require.NoError(t, build_info.NewBuildInfo(a).PostProcess(a))
	require.False(t, build_info.NewBuildInfo(a).Changed())
	t.Setenv("ENT_RUNTIME", "bun")
	t.Setenv("ENT_POSTGRES_DRIVER", "bun")
	b, err := NewConfig(schema, "test")
	require.NoError(t, err)
	require.Equal(t, RuntimeBun, b.Runtime())
	require.Equal(t, PostgresDriverBun, b.PostgresDriver())
	require.Equal(t, RuntimeBun, b.Clone().Runtime())
	require.Equal(t, PostgresDriverBun, b.Clone().PostgresDriver())
	require.True(t, build_info.NewBuildInfo(b).Changed())
	t.Setenv("ENT_RUNTIME", "invalid")
	_, err = NewConfig(schema, "test")
	require.ErrorContains(t, err, "invalid runtime")
}
