package build_info

import "testing"

func TestBuildInfoExplicitExtensions(t *testing.T) {
	legacy, explicit := &BuildInfo{}, &BuildInfo{ExplicitImportExtensions: true}
	if buildInfoEqual(legacy, explicit) || buildInfoEqual(explicit, legacy) {
		t.Fatal("switching import styles must invalidate the generated tree")
	}
}
