package cmd

import (
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"reflect"
	"strings"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/db"
	"github.com/lolopinto/ent/internal/file"
	"github.com/lolopinto/ent/internal/graphql"
	"github.com/lolopinto/ent/internal/prompt"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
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
		ctx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt)
		defer stop()
		stage, err := plan.stage()
		if err != nil {
			return fmt.Errorf("cannot validate deletion before migration: %w", err)
		}
		defer stage.cleanup()
		fmt.Printf("Deleting %s in %s will drop these tables and all their data: %s\n", args[0], plan.migration.Target(), strings.Join(plan.migration.Tables, ", "))
		if !deleteSchemaInfo.disablePrompts {
			approved := false
			p := &prompt.YesNoQuestion{
				Question:   "Delete the schema, its files and these tables? Y/N: ",
				YesHandler: func() { approved = true },
			}
			answer := make(chan error, 1)
			go func() { answer <- prompt.HandlePrompts([]prompt.Prompt{p}) }()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case err := <-answer:
				if err != nil {
					return err
				}
			}
			if !approved {
				return fmt.Errorf("deletion cancelled")
			}
		}

		// Loading and checking the staged project can itself take time. Recheck
		// the real target and inputs even when confirmation was disabled.
		current, err := planSchemaDeletion(args[0])
		if err != nil {
			return err
		}
		if !reflect.DeepEqual(current.migration, plan.migration) ||
			!reflect.DeepEqual(current.editable, plan.editable) ||
			!reflect.DeepEqual(current.after.GetInputSchema(), plan.after.GetInputSchema()) {
			return fmt.Errorf("deletion plan changed during preview, please retry")
		}
		if err := stage.verify(); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		stop()
		return current.apply(stage)
	},
}

type schemaDeletion struct {
	cfg       *codegen.Config
	after     *schema.Schema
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
		if !filepath.IsLocal(rel) {
			return nil, fmt.Errorf("cannot remove file outside the project: %s", path)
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
		return nil, fmt.Errorf("cannot plan deletion: %w. Check the database target and resolve pending changes first", err)
	}
	return &schemaDeletion{
		cfg:       cfg,
		after:     after,
		migration: migration,
		editable:  editable,
	}, nil
}

func (d *schemaDeletion) apply(stage *deletionStage) error {
	committed, revisionErr := d.migration.Apply(d.cfg, stage.cfg)
	if !committed {
		return fmt.Errorf("deletion stopped, sources retained: %w. Check alembic_version and src/schema/.ent/delete-* before retrying. Never install an unapplied deletion revision", revisionErr)
	}
	// Once the drop commits, protect customized files and install the validated
	// tree even if the revision still needs to be moved into versions/.
	publishErr := stage.publish(d)
	if revisionErr != nil || publishErr != nil {
		stage.keep = true
		recovery := "Source files and backups are updated."
		if publishErr != nil {
			publishErr = fmt.Errorf("database migration succeeded but updating files failed: %w", publishErr)
			recovery = "Protect customized files and .bak files before recovering the validated outputs."
		}
		if revisionErr != nil {
			recovery += " Restore the applied revision before running codegen."
		}
		if d.cfg.SchemaSQLFilePath() != "" {
			recovery += " SQL snapshot export was skipped. Run auto_schema --all_sql after recovery."
		}
		return fmt.Errorf("%w. Do not retry deletion. %s Validated project retained at %s", errors.Join(revisionErr, publishErr), recovery, stage.cfg.GetAbsPathToRoot())
	}
	if err := db.ExportSchemaSQL(d.cfg); err != nil {
		return fmt.Errorf("database migration succeeded and source files were updated, but SQL snapshot export failed: %w. Do not retry deletion. Fix the export error and run auto_schema --all_sql with the project's schema directory, engine, empty comparison database and output file", err)
	}
	return nil
}

func regenerate(p *codegen.Processor) error {
	// Custom GraphQL preprocessing loads the newly generated Ent classes.
	if err := new(tscode.Step).ProcessData(p); err != nil {
		return err
	}
	gql := new(graphql.TSStep)
	if err := p.Run([]codegen.Step{gql}, "", codegen.DisablePrompts(), codegen.DisableFormat()); err != nil {
		return err
	}
	if !gql.HasRootQuery() {
		return fmt.Errorf("deletion would leave GraphQL without a root query. Add a custom query or enable the default node query first")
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
