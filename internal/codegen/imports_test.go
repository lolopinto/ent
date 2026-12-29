package codegen

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestExplicitImportExtensions(t *testing.T) {
	cfg := &Config{config: &ConfigurableConfig{Codegen: &CodegenConfig{}}}
	require.False(t, cfg.ShouldUseRelativePaths())
	require.False(t, cfg.ExplicitImportExtensions())
	cfg.config.Codegen.RelativeImports = true
	require.True(t, cfg.ShouldUseRelativePaths())
	require.False(t, cfg.ExplicitImportExtensions())

	cfg.config.Codegen = &CodegenConfig{ExplicitImportExtensions: true}
	clone := cfg.Clone()
	require.True(t, clone.ShouldUseRelativePaths())
	require.True(t, clone.ExplicitImportExtensions())
}
