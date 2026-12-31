package cmd

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/db"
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
	Args:  cobra.MinimumNArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		schemaName := args[0]
		s, err := parseSchemaNoConfig()
		if err != nil {
			return err
		}

		nodeData, err := s.GetNodeDataForNode(schemaName)
		if err != nil {
			return fmt.Errorf("could not find schema %s", schemaName)
		}

		if !deleteSchemaInfo.disablePrompts {
			p := &prompt.YesNoQuestion{
				Question:  fmt.Sprintf("Delete the '%s' schema, its files and its database table? Y/N:", schemaName),
				NoHandler: prompt.ExitHandler,
			}

			if err := prompt.HandlePrompts([]prompt.Prompt{p}); err != nil {
				return err
			}
		}

		remaining, err := removeSchemaSource(schemaName, nodeData.GetSchemaPath()+".ts")
		if err != nil {
			return err
		}
		if err := deleteFiles(nodeData); err != nil {
			return err
		}
		if err := deleteFolders(nodeData); err != nil {
			return err
		}

		// Compare the actual before and after graphs, even without .ent/schema.json.
		// Keep removal tracking enabled while regenerating all surviving nodes.
		opts := []codegen.ConstructOption{
			codegen.PreviousSchema(s),
			codegen.ForceWriteAll(),
		}
		if rootInfo.debugFiles {
			opts = append(opts, codegen.DebugFileMode())
		}
		processor, err := codegen.NewCodegenProcessor(remaining, "src/schema", opts...)
		if err != nil {
			return err
		}

		steps := []codegen.Step{
			new(db.Step),
			&tscode.Step{BackupRemovedQueries: true},
		}

		// db change and then run codegen again for just ent
		// do graphql later separately so that custom graphql isn't run yet
		// since it's done in the pre-process step and we want that only
		// to be run after the ent code is good
		if err := processor.Run(steps, ""); err != nil {
			return err
		}

		// run codegen for graphql now that ent code has been changed
		// can do custom graphql now
		steps2 := []codegen.Step{
			new(graphql.TSStep),
		}
		return processor.Run(steps2, "")
	},
}

func removeSchemaSource(name, source string) (*schema.Schema, error) {
	// Move the exact source out of the reader's *.ts glob until we know the
	// remaining schemas are valid. Another schema may still reference it.
	dir, err := os.MkdirTemp(filepath.Dir(source), ".delete-schema-")
	if err != nil {
		return nil, err
	}
	defer os.Remove(dir) // Keep the backup if restoring it fails.
	backup := filepath.Join(dir, filepath.Base(source))
	if err := os.Rename(source, backup); err != nil {
		return nil, err
	}

	// Rebuild both the resolved graph and the input saved in .ent/schema.json.
	remaining, err := parseSchemaNoConfig()
	if err == nil && remaining.NodeNameExists(name) {
		err = fmt.Errorf("schema %s is still defined without %s", name, source)
	}
	if err != nil {
		return nil, errors.Join(err, os.Rename(backup, source))
	}
	return remaining, os.Remove(backup)
}

func deleteFiles(nodeData *schema.NodeData) error {
	files := getFiles(nodeData)
	for _, file := range files {
		fi, err := os.Stat(file)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if fi.IsDir() {
			return fmt.Errorf("%s is a directory, expected it to be a file. cannot delete", file)
		}
		if err := os.Remove(file); err != nil {
			return err
		}
	}
	return nil
}

func deleteFolders(nodeData *schema.NodeData) error {
	folders := getFolders(nodeData)
	for _, folder := range folders {
		fi, err := os.Stat(folder)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if !fi.IsDir() {
			return fmt.Errorf("%s is not a directory, expected it to be one. cannot delete", folder)
		}
		if err := os.RemoveAll(folder); err != nil {
			return err
		}
	}
	return nil
}

func getFiles(nodeData *schema.NodeData) []string {
	packageName := nodeData.PackageName
	ret := []string{
		fmt.Sprintf("src/ent/generated/%s_base.ts", packageName),
		fmt.Sprintf("src/ent/generated/%s_query_base.ts", packageName),
		fmt.Sprintf("src/ent/%s.ts", packageName),
		fmt.Sprintf("src/graphql/generated/resolvers/%s_type.ts", packageName),
		fmt.Sprintf("src/graphql/generated/resolvers/%s_query_type.ts", packageName),
	}

	return ret
}

func getFolders(nodeData *schema.NodeData) []string {
	packageName := nodeData.PackageName
	ret := []string{
		fmt.Sprintf("src/ent/%s", packageName),
		fmt.Sprintf("src/ent/generated/%s", packageName),
		fmt.Sprintf("src/graphql/generated/resolvers/%s", packageName),
		fmt.Sprintf("src/graphql/generated/mutations/%s", packageName),
	}

	return ret
}
