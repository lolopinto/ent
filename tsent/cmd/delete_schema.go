package cmd

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"

	project "github.com/lolopinto/ent/internal/cmd"
	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/db"
	"github.com/lolopinto/ent/internal/file"
	"github.com/lolopinto/ent/internal/graphql"
	"github.com/lolopinto/ent/internal/prompt"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/tscode"
	"github.com/lolopinto/ent/internal/util"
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
		plan, err := planSchemaDeletion(cmd, args[0])
		if err != nil {
			return err
		}
		fmt.Printf("Deleting %s in %s will drop these tables and all their data: %s\n", args[0], plan.migration.Target(), strings.Join(plan.migration.Tables, ", "))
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
			current, err := planSchemaDeletion(cmd, args[0])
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

func planSchemaDeletion(cmd *cobra.Command, name string) (*schemaDeletion, error) {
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
	raw, err := before.GetInputSchema().WithoutNode(name)
	if err != nil {
		return nil, err
	}
	after, err := schema.ParseFromInputSchema(cfg, raw, base.TypeScript)
	if err != nil {
		return nil, err
	}
	editable := append([]string{source}, tscode.ObsoleteEditableFiles(cfg, before, after)...)
	for _, path := range editable {
		info, err := os.Lstat(path)
		if os.IsNotExist(err) && path != source {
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
	// Evaluated schema values cannot tell us where shared exports came from.
	const checkImports = "scripts/check_schema_imports.ts"
	root := cfg.GetAbsPathToRoot()
	info := project.CommandForConfig(cfg, false)
	if _, err := os.Stat(util.GetPathToScript(checkImports, root, false, info.Runtime)); os.IsNotExist(err) {
		return nil, fmt.Errorf("update @snowtop/ent to a version with delete_schema import checks before deleting a schema")
	}
	if err := runProjectScript(cmd, root, info, checkImports, source); err != nil {
		return nil, fmt.Errorf("cannot verify schema imports: %w", err)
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

func (d *schemaDeletion) apply() error {
	p := d.processor
	// Keep sources intact until the migration succeeds.
	if err := d.migration.Apply(p.Config); err != nil {
		return fmt.Errorf("migration failed, sources retained: %w. Inspect migration status before retrying", err)
	}
	if err := d.regenerate(); err != nil {
		return fmt.Errorf("database migration succeeded but regeneration failed: %w. Check the .bak files, fix the error and regenerate before making further schema changes", err)
	}
	if err := db.ExportSchemaSQL(p.Config); err != nil {
		retry := "run tsent codegen --write-all"
		if len(p.Schema.Nodes) == 0 && len(p.Schema.Enums) == 0 {
			retry = "regenerate the snapshot with auto_schema --all_sql using the project's database and file settings"
		}
		return fmt.Errorf("database migration succeeded and source files were updated, but SQL snapshot export failed: %w. Do not retry deletion. Fix the export error and %s", err, retry)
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
