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
	"github.com/lolopinto/ent/internal/util"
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

	configPath, err := cfg.GetBiomeConfigPath()
	require.NoError(t, err)
	require.Equal(t, localConfigPath, configPath)
}

func TestBiomeConfigPathFallsBackToRepoDefault(t *testing.T) {
	tmpDir := t.TempDir()

	cfg := &Config{
		absPathToRoot:    tmpDir,
		absPathToConfigs: tmpDir,
	}

	configPath, err := cfg.GetBiomeConfigPath()
	require.NoError(t, err)
	require.Equal(t, util.GetAbsolutePath("../../ts/biome.json"), configPath)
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

func TestRuntimeExtensionMetadata(t *testing.T) {
	dir := t.TempDir()
	cfg := &Config{absPathToRoot: dir, absPathToConfigs: filepath.Join(dir, "src", "schema")}
	run := func(extensions ...*input.DBExtension) {
		t.Helper()
		model, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, &input.Schema{
			Nodes: map[string]*input.Node{"Record": {Fields: []*input.Field{
				{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
			}}},
			GlobalSchema: &input.GlobalSchema{DBExtensions: extensions},
		}, base.TypeScript)
		require.NoError(t, err)
		processor, err := NewCodegenProcessor(model, "", ProcessorConfig(cfg))
		require.NoError(t, err)
		require.NoError(t, processor.Run(nil, "", DisableFormat(), DisablePrompts()))
	}
	target := filepath.Join(cfg.absPathToConfigs, ".ent", "extensions.json")
	run()
	require.NoFileExists(t, target)
	one := &input.DBExtension{Name: "vector", InstallSchema: `Shared "Types"`, Version: "0.8.0"}
	two := &input.DBExtension{Name: "hstore", ProvisionedBy: "external", InstallSchema: "public"}
	run(one, two)
	contents, err := os.ReadFile(target)
	require.NoError(t, err)
	require.JSONEq(t, `{"extensions":[
        {"name":"hstore","installSchema":"public","provisionedBy":"external","dropCascade":false},
        {"name":"vector","installSchema":"Shared \"Types\"","version":"0.8.0","provisionedBy":"ent","dropCascade":false}
    ]}`, string(contents))
	run(two, one)
	again, err := os.ReadFile(target)
	require.NoError(t, err)
	require.Equal(t, contents, again)
	cfg.SetDummyWrite(true)
	run()
	require.FileExists(t, target)
	cfg.SetDummyWrite(false)
	run(one)
	data, err := os.ReadFile(target)
	require.NoError(t, err)
	require.NotContains(t, string(data), "hstore")
	run()
	require.NoFileExists(t, target)
}
