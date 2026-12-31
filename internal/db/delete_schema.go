package db

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/lolopinto/ent/internal/auto_schema"
	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/schema"
)

// DeletionPlan holds the exact schema.py that was compared with the live DB.
type DeletionPlan struct {
	Tables   []string
	metadata []byte
	preview  deletionPreview
}

type deletionPreview struct {
	Database string           `json:"database"`
	Schema   string           `json:"schema"`
	Heads    []string         `json:"heads"`
	Changes  migrationChanges `json:"changes"`
}

func (d *DeletionPlan) Target() string {
	if d.preview.Schema != "" {
		return fmt.Sprintf("database %q, schema %q", d.preview.Database, d.preview.Schema)
	}
	return fmt.Sprintf("SQLite database %q", d.preview.Database)
}

type migrationChanges map[string][]migrationChange

// Preserve operation details (index names, edge metadata, etc.) when
// returning the reviewed plan to auto_schema for final verification.
type migrationChange map[string]any

// PlanDeletion checks the live DB independently of the codegen snapshot.
// Both comparisons use temporary metadata so declining leaves schema.py intact.
func PlanDeletion(cfg *codegen.Config, before, after *schema.Schema, table string) (*DeletionPlan, error) {
	if cfg.GetUserOverridenFiles()[filepath.Join("src", "schema", "schema.py")] {
		return nil, fmt.Errorf("cannot migrate an overridden schema.py")
	}
	dir, err := os.MkdirTemp("", "ent-delete-schema-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	preview := func(s *dbSchema) (*deletionPreview, error) {
		if err := s.renderSchema(cfg, dir); err != nil {
			return nil, err
		}
		var buf bytes.Buffer
		flag := "--deletion_metadata=" + filepath.Join(dir, "schema.py")
		if err := auto_schema.RunPythonCommandWriter(cfg, &buf, flag); err != nil {
			if strings.Contains(err.Error(), "unrecognized arguments: --deletion_metadata") {
				return nil, fmt.Errorf("update auto_schema to a version with delete_schema support before deleting a schema")
			}
			return nil, err
		}
		var plan deletionPreview
		if err := json.Unmarshal(buf.Bytes(), &plan); err != nil {
			return nil, err
		}
		if plan.Database == "" || plan.Changes == nil || plan.Heads == nil {
			return nil, fmt.Errorf("missing database comparison or migration heads")
		}
		return &plan, nil
	}

	current, next := newDBSchema(before, cfg), newDBSchema(after, cfg)
	pending, err := preview(current)
	if err != nil {
		return nil, err
	}
	if len(pending.Changes) != 0 {
		return nil, fmt.Errorf("database does not match the current schema: %v", pending.Changes)
	}
	changes, err := preview(next)
	if err != nil {
		return nil, err
	}
	if changes.Database != pending.Database || changes.Schema != pending.Schema || !slices.Equal(changes.Heads, pending.Heads) {
		return nil, fmt.Errorf("database target or migration heads changed during preview")
	}
	tables, err := validateDeletion(current, next, table, changes.Changes)
	if err != nil {
		return nil, err
	}
	metadata, err := os.ReadFile(filepath.Join(dir, "schema.py"))
	if err != nil {
		return nil, err
	}
	return &DeletionPlan{Tables: tables, metadata: metadata, preview: *changes}, nil
}

func (d *DeletionPlan) StageMetadata(staged *codegen.Config) error {
	return os.WriteFile(filepath.Join(staged.GetRootPathToConfigs(), "schema.py"), d.metadata, 0666)
}

// Apply uses the staged metadata but keeps Alembic on the live project's
// history and connection. A committed drop requires installing the validated
// files even when auto_schema could not publish the revision.
func (d *DeletionPlan) Apply(cfg, staged *codegen.Config) (committed bool, err error) {
	approved, err := json.Marshal(d.preview)
	if err != nil {
		return false, err
	}
	path := filepath.Join(staged.GetRootPathToConfigs(), "schema.py")
	err = auto_schema.RunPythonCommand(cfg, "--deletion_metadata="+path, "--apply_deletion="+string(approved))
	// Reserved for RevisionPublicationError in auto_schema/cli/__init__.py.
	const revisionUnpublished = 42
	var exit *exec.ExitError
	return err == nil || (errors.As(err, &exit) && exit.ExitCode() == revisionUnpublished), err
}

func ExportSchemaSQL(cfg *codegen.Config) error {
	args := schemaSQLArgs(cfg, "--all_sql")
	if len(args) == 0 {
		return nil
	}
	return auto_schema.RunPythonCommand(cfg, args...)
}

// Dropping the last owner of an association can also remove an edge table
// and, for the last association in the project, assoc_edge_config itself.
func validateDeletion(current, next *dbSchema, table string, changes migrationChanges) ([]string, error) {
	var expected []string
	for name := range current.tableMap {
		if next.tableMap[name] == nil {
			expected = append(expected, name)
		}
	}
	if !slices.Contains(expected, table) {
		return nil, fmt.Errorf("expected to remove table %q", table)
	}
	var drops []string
	for name, ops := range changes {
		for _, op := range ops {
			switch op["change"] {
			case "drop_table":
				if slices.Contains(expected, name) {
					drops = append(drops, name)
					continue
				}
			case "drop_index", "drop_full_text_index", "drop_check_constraint", "remove_rows":
				if slices.Contains(expected, name) {
					continue
				}
			case "remove_edges":
				if name == "assoc_edge_config" {
					continue
				}
			case "drop_enum":
				if name == "enum_schema" {
					continue
				}
			}
			return nil, fmt.Errorf("unexpected database change %q on %q", op["change"], name)
		}
	}
	sort.Strings(drops)
	sort.Strings(expected)
	if !slices.Equal(drops, expected) {
		return nil, fmt.Errorf("expected table drops %v, got %v", expected, drops)
	}
	return drops, nil
}
