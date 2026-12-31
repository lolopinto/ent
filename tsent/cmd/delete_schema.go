package cmd

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/db"
	"github.com/lolopinto/ent/internal/file"
	"github.com/lolopinto/ent/internal/graphql"
	"github.com/lolopinto/ent/internal/prompt"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/tscode"
	"github.com/spf13/cobra"
)

type deleteSchemaArgs struct {
	disablePrompts bool
}

var deleteSchemaInfo deleteSchemaArgs

var deleteSchemaCmd = &cobra.Command{
	Use:   "delete_schema",
	Short: "deletes the given schema",
	Args:  cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		plan, err := planSchemaDeletion(args[0])
		if err != nil {
			return err
		}
		fmt.Printf("Deleting %s will drop these tables and all their data: %s\n", args[0], strings.Join(plan.migration.Tables, ", "))
		if !deleteSchemaInfo.disablePrompts {
			p := &prompt.YesNoQuestion{
				Question:  "Delete the schema, its files and these tables? Y/N: ",
				NoHandler: prompt.ExitHandler,
			}
			if err := prompt.HandlePrompts([]prompt.Prompt{p}); err != nil {
				return err
			}
			// The user may have left the prompt open while another process
			// edited a schema or migrated the database. Revalidate before
			// auto_schema computes the actual migration from the live DB.
			current, err := planSchemaDeletion(args[0])
			if err != nil {
				return err
			}
			if !reflect.DeepEqual(current.migration, plan.migration) ||
				!reflect.DeepEqual(current.editable, plan.editable) ||
				!reflect.DeepEqual(current.processor.Schema.GetInputSchema(), plan.processor.Schema.GetInputSchema()) {
				return fmt.Errorf("deletion plan changed during confirmation, please retry")
			}
			plan = current
		}
		return plan.apply()
	},
}

type schemaDeletion struct {
	processor *codegen.Processor
	migration *db.DeletionPlan
	editable  []string
}

func planSchemaDeletion(name string) (*schemaDeletion, error) {
	cfg, err := codegen.NewConfig("src/schema", "")
	if err != nil {
		return nil, err
	}
	cfg.SetDebugFilesMode(rootInfo.debugFiles)
	before, err := parseSchemaFromConfig(cfg)
	if err != nil {
		return nil, err
	}
	node, err := before.GetNodeDataForNode(name)
	if err != nil {
		return nil, fmt.Errorf("could not find schema %s", name)
	}
	if err := codegen.CheckSchemaSnapshot(cfg, before); err != nil {
		return nil, fmt.Errorf("%w. Review pending changes and run tsent codegen before deleting a schema", err)
	}
	source := filepath.Join(cfg.GetAbsPathToRoot(), node.GetSchemaPath()+".ts")
	after, err := parseWithoutSource(cfg, source)
	if err != nil {
		return nil, err
	}
	// Imports and computed inputs must not change surviving declarations.
	old, next := before.GetInputSchema(), after.GetInputSchema()
	if next.Nodes[name] != nil || len(old.Nodes) != len(next.Nodes)+1 ||
		!reflect.DeepEqual(old.GlobalSchema, next.GlobalSchema) || !reflect.DeepEqual(old.SharedRevisions, next.SharedRevisions) {
		return nil, fmt.Errorf("removing %s must delete only the %s schema", source, name)
	}
	for key, n := range next.Nodes {
		if !reflect.DeepEqual(old.Nodes[key], n) {
			return nil, fmt.Errorf("removing %s would also change %s", source, key)
		}
	}
	for key, pattern := range next.Patterns {
		if !reflect.DeepEqual(old.Patterns[key], pattern) {
			return nil, fmt.Errorf("removing %s would also change pattern %s", source, key)
		}
	}
	editable := append([]string{source}, tscode.ObsoleteEditableFiles(cfg, before, after)...)
	for _, path := range editable {
		info, err := os.Lstat(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		rel, err := filepath.Rel(cfg.GetAbsPathToRoot(), path)
		if err != nil {
			return nil, err
		}
		if cfg.GetUserOverridenFiles()[rel] {
			return nil, fmt.Errorf("cannot remove overridden file %s, review the override before deleting the schema", rel)
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("expected a regular file at %s", path)
		}
	}
	migration, err := db.PlanDeletion(cfg, before, after, node.TableName)
	if err != nil {
		return nil, fmt.Errorf("cannot plan deletion: %w. Resolve pending database changes first", err)
	}
	return &schemaDeletion{
		processor: codegen.NewFullProcessor(cfg, after),
		migration: migration,
		editable:  editable,
	}, nil
}

// Run the real schema reader so references, inherited edges and last-use
// patterns resolve exactly as they will on the next codegen. Always restore
// the source before prompting, including on parse failure.
func parseWithoutSource(cfg *codegen.Config, source string) (remaining *schema.Schema, err error) {
	dir, err := os.MkdirTemp(filepath.Dir(source), ".delete-schema-")
	if err != nil {
		return nil, err
	}
	defer os.Remove(dir) // keep the original if restoring it fails
	backup := filepath.Join(dir, filepath.Base(source))
	if err := os.Rename(source, backup); err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, os.Rename(backup, source)) }()
	return parseSchemaFromConfig(cfg)
}

func (d *schemaDeletion) apply() error {
	p := d.processor
	// Keep sources intact until the migration succeeds.
	if err := d.migration.Apply(p); err != nil {
		return fmt.Errorf("migration failed, sources retained: %w. Inspect migration status before retrying", err)
	}
	if err := d.regenerate(); err != nil {
		return fmt.Errorf("database migration succeeded but regeneration failed: %w. Check the .bak files, fix the error and regenerate before making further schema changes", err)
	}
	return nil
}

func (d *schemaDeletion) regenerate() error {
	p := d.processor
	for _, path := range d.editable {
		if err := file.BackupRemovedFile(path); err != nil {
			return err
		}
	}
	// Custom GraphQL preprocessing loads the newly generated Ent classes.
	if err := new(tscode.Step).ProcessData(p); err != nil {
		return err
	}
	if err := p.Run([]codegen.Step{new(graphql.TSStep)}, "", codegen.DisablePrompts(), codegen.DisableFormat()); err != nil {
		return err
	}
	obsolete, err := danglingFiles(p.Config)
	if err != nil {
		return err
	}
	for _, rel := range obsolete {
		if err := file.RemoveIfGenerated(p.Config, filepath.Join(p.Config.GetAbsPathToRoot(), rel)); err != nil {
			return err
		}
	}
	if err := p.FormatTS(); err != nil {
		return err
	}
	return p.WriteSchema()
}
