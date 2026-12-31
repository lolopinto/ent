package db

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"

	"github.com/lolopinto/ent/internal/auto_schema"
	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/schema"
)

// DeletionPlan holds the exact schema.py that was compared with the live DB.
type DeletionPlan struct {
	Tables   []string
	metadata []byte
}

type migrationChanges map[string][]migrationChange

type migrationChange struct {
	Change string `json:"change"`
}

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
	preview := func(s *dbSchema) (migrationChanges, error) {
		if err := s.renderSchema(cfg, dir); err != nil {
			return nil, err
		}
		var buf bytes.Buffer
		if err := auto_schema.PreviewChanges(cfg, dir, &buf); err != nil {
			return nil, err
		}
		var changes migrationChanges
		if err := json.Unmarshal(buf.Bytes(), &changes); err != nil {
			return nil, err
		}
		if changes == nil {
			return nil, fmt.Errorf("missing database comparison")
		}
		return changes, nil
	}

	current, next := newDBSchema(before, cfg), newDBSchema(after, cfg)
	pending, err := preview(current)
	if err != nil {
		return nil, err
	}
	if len(pending) != 0 {
		return nil, fmt.Errorf("database does not match the current schema: %v", pending)
	}
	changes, err := preview(next)
	if err != nil {
		return nil, err
	}
	tables, err := validateDeletion(current, next, table, changes)
	if err != nil {
		return nil, err
	}
	metadata, err := os.ReadFile(filepath.Join(dir, "schema.py"))
	if err != nil {
		return nil, err
	}
	return &DeletionPlan{Tables: tables, metadata: metadata}, nil
}

// Apply uses the normal migration and SQL snapshot path, without re-running
// the incremental change detector or the schema writer.
func (d *DeletionPlan) Apply(p *codegen.Processor) error {
	s := newDBSchema(p.Schema, p.Config)
	s.before = checkDBFilesInfo(p.Config)
	path := filepath.Join(p.Config.GetRootPathToConfigs(), "schema.py")
	if err := os.WriteFile(path, d.metadata, 0666); err != nil {
		return err
	}
	return s.makeDBChanges(p)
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
			switch op.Change {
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
			return nil, fmt.Errorf("unexpected database change %q on %q", op.Change, name)
		}
	}
	sort.Strings(drops)
	sort.Strings(expected)
	if !slices.Equal(drops, expected) {
		return nil, fmt.Errorf("expected table drops %v, got %v", expected, drops)
	}
	return drops, nil
}
