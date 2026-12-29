package cmd

import (
	"os"

	launcher "github.com/lolopinto/ent/internal/cmd"
	"github.com/spf13/cobra"
)

var migrateCmd = &cobra.Command{
	Use:   "migrate",
	Short: "Migrate application source code",
}

var migrateImportsCmd = &cobra.Command{
	Use:     "imports",
	Short:   "Update TypeScript imports and build scripts for Node ESM and CommonJS",
	Example: "  tsent migrate imports --dry-run\n  tsent migrate imports",
	Args:    cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		dir, err := os.Getwd()
		if err != nil {
			return err
		}
		info, err := launcher.MigrationCommandInfo(dir)
		if err != nil {
			return err
		}
		var args []string
		for _, flag := range []string{"dry-run", "relative"} {
			enabled, err := cmd.Flags().GetBool(flag)
			if err != nil {
				return err
			}
			if enabled {
				args = append(args, "--"+flag)
			}
		}
		return runProjectScript(cmd, dir, info, "scripts/migrate_imports.ts", args...)
	},
}
