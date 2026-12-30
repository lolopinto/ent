package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/util"
	"gopkg.in/yaml.v3"
)

type runtimeConfig struct {
	Runtime        string `yaml:"runtime"`
	PostgresDriver string `yaml:"postgresDriver"`
}

func readRuntimeConfig(dirPath string) (*runtimeConfig, error) {
	paths := []string{
		"ent.yml",
		"src/ent.yml",
		"src/graphql/ent.yml",
	}

	for _, relPath := range paths {
		path := filepath.Join(dirPath, relPath)
		fi, err := os.Stat(path)
		if err != nil || fi.IsDir() {
			continue
		}
		b, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var cfg runtimeConfig
		if err := yaml.Unmarshal(b, &cfg); err != nil {
			continue
		}
		if _, err := codegenapi.ParseRuntimeValue(cfg.Runtime); err != nil {
			return nil, err
		}
		if _, err := codegenapi.ParsePostgresDriverValue(cfg.PostgresDriver); err != nil {
			return nil, err
		}
		return &cfg, nil
	}
	return nil, nil
}

type CommandInfo struct {
	Name    string
	Args    []string
	Env     []string
	Runtime string
}

func GetCommandInfo(dirPath string, fromTest bool) (*CommandInfo, error) {
	return getCommandInfo(dirPath, fromTest, false)
}

// Import migration has to work before ent.config.ts or its imports can load.
// Honor the environment and YAML, otherwise use an installed launcher.
func MigrationCommandInfo(dirPath string) (*CommandInfo, error) {
	return getCommandInfo(dirPath, false, true)
}

func getCommandInfo(dirPath string, fromTest, migration bool) (*CommandInfo, error) {
	var cfg *runtimeConfig
	if !fromTest {
		var err error
		cfg, err = readRuntimeConfig(dirPath)
		if err != nil {
			return nil, err
		}
	}
	if cfg == nil {
		cfg = &runtimeConfig{}
	}
	// Migration cannot evaluate the TypeScript config to discover a Bun-only
	// project. Fall back only when Node is absent, before running any script.
	// ResolveRuntime still applies explicit environment overrides last.
	if migration && cfg.Runtime == "" {
		_, nodeErr := exec.LookPath("node")
		_, bunErr := exec.LookPath("bun")
		if nodeErr != nil && bunErr == nil {
			cfg.Runtime = string(codegenapi.RuntimeBun)
		}
	}
	target, driver, err := codegenapi.ResolveRuntime(cfg.Runtime, cfg.PostgresDriver)
	if err != nil {
		return nil, err
	}
	if !fromTest && !migration {
		target, driver, err = ProjectRuntime(dirPath, target, driver)
		if err != nil {
			return nil, err
		}
	}
	return commandInfo(dirPath, fromTest, target, driver), nil
}

// CommandForConfig keeps the schema reader, GraphQL scripts and generated
// exports on the same target already selected for this codegen invocation.
func CommandForConfig(cfg codegenapi.Config, fromTest bool) *CommandInfo {
	return commandInfo(cfg.GetAbsPathToRoot(), fromTest, cfg.Runtime(), cfg.PostgresDriver())
}

func commandInfo(dirPath string, fromTest bool, target codegenapi.Runtime, driver codegenapi.PostgresDriver) *CommandInfo {
	env := os.Environ()
	runtime, postgresDriver := string(target), string(driver)
	// Select source targets in the application's package.json imports map
	// before dist exists (and even when a previous build is present).
	cmdName := "node"
	cmdArgs := []string{"--conditions=development"}
	if target == codegenapi.RuntimeBun {
		cmdName = "bun"
	} else {
		cmdArgs = append(cmdArgs, "--import", util.GetPathToScript("scripts/register_tsx.mjs", dirPath, fromTest, runtime))
	}
	env = append(env, "ENT_RUNTIME="+runtime)
	env = append(env, "ENT_POSTGRES_DRIVER="+postgresDriver)

	// append LOCAL_SCRIPT_PATH so we know. in typescript...
	if util.EnvIsTrue("LOCAL_SCRIPT_PATH") {
		env = append(env, "LOCAL_SCRIPT_PATH=true")
	}

	return &CommandInfo{
		Name:    cmdName,
		Args:    cmdArgs,
		Env:     env,
		Runtime: runtime,
	}
}

// ProjectRuntime reads only the launcher and driver. The schema reader owns
// interpretation of ent.config.ts, including imports and choice of file.
// Projects without a TypeScript config keep the existing YAML/env target.
func ProjectRuntime(dir string, launcher codegenapi.Runtime, driver codegenapi.PostgresDriver) (codegenapi.Runtime, codegenapi.PostgresDriver, error) {
	for _, name := range []string{"src/ent.config.ts", "ent.config.ts"} {
		if _, err := os.Stat(filepath.Join(dir, name)); os.IsNotExist(err) {
			continue
		} else if err != nil {
			return "", "", err
		}
		target, pg, err := readProjectRuntime(dir, launcher, launcher, driver)
		if err == nil {
			return target, pg, nil
		}
		// A TS project can require a different loader from the legacy YAML
		// target (e.g. a project importing bun:sqlite). Accept
		// the other loader only if the resolved config actually selects it.
		other := codegenapi.RuntimeBun
		if launcher == codegenapi.RuntimeBun {
			other = codegenapi.RuntimeNode
		}
		if target, pg, retryErr := readProjectRuntime(dir, other, launcher, driver); retryErr == nil && target == other {
			return target, pg, nil
		}
		return "", "", fmt.Errorf("reading %s: %w", name, err)
	}
	return launcher, driver, nil
}

func readProjectRuntime(dir string, launcher, defaultRuntime codegenapi.Runtime, driver codegenapi.PostgresDriver) (codegenapi.Runtime, codegenapi.PostgresDriver, error) {
	info := commandInfo(dir, false, launcher, driver)
	script := util.GetPathToScript("scripts/read_runtime.ts", dir, false, info.Runtime)
	command := exec.Command(info.Name, append(info.Args, script)...)
	command.Dir = dir
	// Do not pass info.Env here. It contains synthesized defaults which
	// would mask the TypeScript settings we are trying to discover.
	out, err := command.Output()
	if err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			return "", "", fmt.Errorf("%w: %s", err, exit.Stderr)
		}
		return "", "", err
	}
	var cfg runtimeConfig
	if err := json.Unmarshal(out, &cfg); err != nil {
		return "", "", err
	}
	if cfg.Runtime == "" && cfg.PostgresDriver == "" {
		return defaultRuntime, driver, nil
	}
	return codegenapi.ResolveRuntime(cfg.Runtime, cfg.PostgresDriver)
}
