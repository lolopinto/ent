package codegen

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/require"
)

func TestGlobalSchemaChangeForcesWriteAll(t *testing.T) {
	tmpDir := t.TempDir()
	schemaDir := filepath.Join(tmpDir, ".ent")
	require.NoError(t, os.MkdirAll(schemaDir, 0o755))

	existingInput := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			TransformsEdges: false,
		},
	}

	b, err := json.Marshal(existingInput)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(schemaDir, "schema.json"), b, 0o644))

	currentInput := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			TransformsEdges: true,
		},
	}

	currentSchema, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, currentInput, base.TypeScript)
	require.NoError(t, err)

	cfg := &Config{
		absPathToRoot:    tmpDir,
		absPathToConfigs: tmpDir,
	}

	processor, err := NewCodegenProcessor(currentSchema, "", ProcessorConfig(cfg))
	require.NoError(t, err)
	require.True(t, processor.Config.WriteAllFiles())
}

func TestFallbackRequiresMissingSnapshot(t *testing.T) {
	cfg := &Config{absPathToRoot: t.TempDir()}
	s, err := schema.ParseFromInputSchema(cfg, &input.Schema{}, base.TypeScript)
	require.NoError(t, err)
	p, err := NewCodegenProcessor(s, "", ProcessorConfig(cfg), FallbackSchema(s))
	require.NoError(t, err)
	require.True(t, p.Config.UseChanges())

	snapshot := cfg.GetPathToSchemaFile()
	require.NoError(t, os.MkdirAll(filepath.Dir(snapshot), 0755))
	require.NoError(t, os.WriteFile(snapshot, []byte("{"), 0644))
	_, err = NewCodegenProcessor(s, "", ProcessorConfig(cfg), FallbackSchema(s))
	require.ErrorContains(t, err, snapshot)
	// Ordinary codegen can still recover by doing a full generation.
	p, err = NewCodegenProcessor(s, "", ProcessorConfig(cfg))
	require.NoError(t, err)
	require.True(t, p.Config.WriteAllFiles())
}

func TestBiomeConfigPathPrefersLocalConfig(t *testing.T) {
	tmpDir := t.TempDir()
	localConfigPath := filepath.Join(tmpDir, "biome.json")
	require.NoError(
		t,
		os.WriteFile(
			localConfigPath,
			[]byte(`{
  "formatter": {
    "indentStyle": "space",
    "indentWidth": 4,
    "lineWidth": 100
  },
  "javascript": {
    "formatter": {
      "quoteStyle": "single",
      "trailingCommas": "none",
      "semicolons": "as-needed"
    }
  }
}`),
			0o644,
		),
	)

	cfg := &Config{
		absPathToRoot:    tmpDir,
		absPathToConfigs: tmpDir,
	}

	configPath, cleanup, err := cfg.biomeConfigPath()
	require.NoError(t, err)
	cleanup()
	require.Equal(t, localConfigPath, configPath)
	require.FileExists(t, localConfigPath)
}

func TestBiomeConfigPathFallsBackToRepoDefault(t *testing.T) {
	tmpDir := t.TempDir()

	cfg := &Config{
		absPathToRoot:    tmpDir,
		absPathToConfigs: tmpDir,
	}

	configPath, cleanup, err := cfg.biomeConfigPath()
	require.NoError(t, err)
	want, err := os.ReadFile("../../ts/biome.json")
	require.NoError(t, err)
	got, err := os.ReadFile(configPath)
	cleanup()
	require.NoError(t, err)
	require.Equal(t, want, got)
	require.NoFileExists(t, filepath.Join(tmpDir, "biome.json"))
	require.NoFileExists(t, configPath)
}

func TestPrettierConfigSelectsPrettierFormatter(t *testing.T) {
	cfg := &Config{
		config: &ConfigurableConfig{
			Codegen: &CodegenConfig{
				Prettier: &PrettierConfig{Custom: true},
			},
		},
	}

	require.True(t, cfg.HasPrettierConfig())
	require.True(t, cfg.UsePrettierFormatter())
}

func TestForcePrettierSelectsPrettierFormatter(t *testing.T) {
	cfg := &Config{
		forcePrettier: true,
	}

	require.False(t, cfg.HasPrettierConfig())
	require.True(t, cfg.UsePrettierFormatter())
}
