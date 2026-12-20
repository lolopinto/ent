package codegen

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"

	"github.com/lolopinto/ent/internal/schema/input"
)

// This is a deployable subset of the parsed schema. Never include connection
// details, branch state, or arbitrary properties supplied by a helper package.
func writeRuntimeExtensions(schemaDir string, extensions []*input.DBExtension) error {
	dir := filepath.Join(schemaDir, ".ent")
	target := filepath.Join(dir, "extensions.json")
	if len(extensions) == 0 {
		if err := os.Remove(target); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}

	sorted := append([]*input.DBExtension(nil), extensions...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Name < sorted[j].Name })
	data, err := json.MarshalIndent(struct {
		Extensions []*input.DBExtension `json:"extensions"`
	}{sorted}, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if existing, err := os.ReadFile(target); err == nil && bytes.Equal(existing, data) {
		return nil
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	// A server starting during codegen must see a complete declaration.
	tmp, err := os.CreateTemp(dir, ".extensions-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(data); err == nil {
		err = tmp.Chmod(0o644)
	}
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(tmp.Name(), target)
}
