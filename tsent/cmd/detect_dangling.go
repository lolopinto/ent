package cmd

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/file"
	"github.com/lolopinto/ent/internal/fns"
	"github.com/lolopinto/ent/internal/graphql"
	"github.com/lolopinto/ent/internal/tscode"
	"github.com/spf13/cobra"
)

type detectDanglingArgs struct {
	deleteFiles bool
}

var detectDanglingInfo detectDanglingArgs

var paths = []string{
	"src/ent/generated",
	"src/graphql/generated",
}

// list or delete
var detectDanglingFilesCmd = &cobra.Command{
	Use:   "detect_dangling",
	Short: "detects any dangling schema files",
	Args:  cobra.MaximumNArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		cfg, err := codegen.NewConfig("src/schema", "")
		if err != nil {
			return err
		}
		cfg.SetDummyWrite(true)

		s, err := parseSchemaFromConfig(cfg)
		if err != nil {
			return err
		}

		opts := []codegen.ConstructOption{
			codegen.ProcessorConfig(cfg),
			codegen.WriteAll(),
		}

		processor, err := codegen.NewCodegenProcessor(s, "src/schema", opts...)
		if err != nil {
			return err
		}

		steps := []codegen.Step{
			new(tscode.Step),
			new(graphql.TSStep),
		}
		if err := processor.Run(steps, ""); err != nil {
			return err
		}

		dangling, err := danglingFiles(cfg)
		if err != nil {
			return err
		}

		if len(dangling) == 0 {
			fmt.Printf("no dangling files\n")
			return nil
		}

		fmt.Print("list of dangling files: \n")
		for _, f := range dangling {
			fmt.Printf("%s\n", f)
		}

		if !detectDanglingInfo.deleteFiles {
			return nil
		}

		var funcs fns.FunctionList
		for _, f := range dangling {
			funcs = append(funcs, file.GetDeleteFileFunction(cfg, f))
		}
		if err := fns.RunParallel(funcs); err != nil {
			return err
		}
		fmt.Println("successfully deleted!")
		return nil
	},
}

func danglingFiles(cfg *codegen.Config) ([]string, error) {
	if !cfg.WriteAllFiles() {
		return nil, fmt.Errorf("detecting dangling files requires a full codegen run")
	}
	changed := make(map[string]bool)
	for _, name := range cfg.GetChangedTSFiles() {
		rel, err := filepath.Rel(cfg.GetAbsPathToRoot(), name)
		if err != nil {
			return nil, err
		}
		changed[rel] = true
	}
	var dangling []string
	for _, dir := range getGeneratedPaths() {
		if err := detectDangling(cfg.GetAbsPathToRoot(), dir, changed, &dangling); err != nil {
			return nil, err
		}
	}
	return dangling, nil
}

func detectDangling(root, dir string, changed map[string]bool, dangling *[]string) error {
	return fs.WalkDir(os.DirFS(root), filepath.ToSlash(dir), func(path string, info fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		if filepath.Ext(path) != ".ts" {
			return nil
		}
		path = filepath.FromSlash(path)
		if !changed[path] {
			*dangling = append(*dangling, path)
		}
		return nil
	})
}

func getGeneratedPaths() []string {
	if os.IsPathSeparator('/') {
		return paths
	}

	ret := make([]string, len(paths))
	for i, p := range paths {
		parts := strings.Split(p, "/")
		ret[i] = strings.Join(parts, string(os.PathSeparator))
	}
	return ret
}
