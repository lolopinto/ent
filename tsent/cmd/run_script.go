package cmd

import (
	"os/exec"

	cmd2 "github.com/lolopinto/ent/internal/cmd"
	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/util"
	"github.com/spf13/cobra"
)

var runScriptCmd = &cobra.Command{
	Use:   "run_script",
	Short: "run script",
	Args:  cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		// usually a path like scripts/fix_action_exports.ts
		script := args[0]

		cfg, err := codegen.NewConfig("src/schema", "")
		if err != nil {
			return err
		}

		cmdInfo, err := cmd2.GetCommandInfo(cfg.GetAbsPathToRoot(), false)
		if err != nil {
			return err
		}
		return runProjectScript(cmd, cfg.GetAbsPathToRoot(), cmdInfo, script)
	},
}

func runProjectScript(cmd *cobra.Command, dir string, info *cmd2.CommandInfo, script string, args ...string) error {
	scriptPath := util.GetPathToScript(script, dir, false, info.Runtime)
	cmdArgs := append(info.Args, scriptPath)
	command := exec.Command(info.Name, append(cmdArgs, args...)...)
	command.Dir = dir
	command.Stderr = cmd.ErrOrStderr()
	command.Stdout = cmd.OutOrStdout()
	command.Env = info.Env
	return command.Run()
}
