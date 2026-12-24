// Package ts provides the TypeScript project's default formatter configuration to tsent.
package ts

import _ "embed"

//go:embed biome.json
var biomeConfig string

// DefaultBiomeConfig is used when the consumer has no Biome configuration.
func DefaultBiomeConfig() string { return biomeConfig }
