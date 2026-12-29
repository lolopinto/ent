package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/testingutils"
	"github.com/lolopinto/ent/internal/util"
	"gopkg.in/yaml.v3"
)

func GetTsconfigPaths() string {
	return util.GetEnv("TSCONFIG_PATHS", "tsconfig-paths/register")
}

// initial args for ts-node-script
// we need tsconfig.json referenced because of relative paths like src/ent/generated/types.ts
func GetArgsForTsNodeScript(rootPath string) []string {
	return []string{
		// this seems to let the errors pass through as opposed to giving compile error
		"--log-error", // TODO spend more time figuring this out
		"--project",
		// TODO this should find the tsconfig.json and not assume there's one at the root but fine for now
		// same in generate_ts_code.go
		filepath.Join(rootPath, "tsconfig.json"),
		"--transpileOnly",
		"-r",
		GetTsconfigPaths(),
	}
}

type runtimeConfig struct {
	Codegen struct {
		ExplicitImportExtensions bool `yaml:"explicitImportExtensions"`
	} `yaml:"codegen"`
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

func UseSwc() bool {
	return util.EnvIsTrue("ENABLE_SWC")
}

type CommandInfo struct {
	Name    string
	Args    []string
	Env     []string
	UseSwc  bool
	Runtime string
}

func (cmdInfo *CommandInfo) MaybeSetupSwcrc(dirPath string) func() {
	swcPath := filepath.Join(dirPath, ".swcrc")
	_, err := os.Stat(swcPath)

	shouldCleanup := false
	cleanup := func() {
		if shouldCleanup {
			os.Remove(swcPath)
		}
	}
	if err != nil && os.IsNotExist(err) {
		// temp .swcrc file to be used
		// probably need this for parse_ts too
		err = os.WriteFile(swcPath, []byte(`{
		"$schema": "http://json.schemastore.org/swcrc",
    "jsc": {
        "parser": {
            "syntax": "typescript",
            "decorators": true
        },
        "target": "es2020",
        "keepClassNames":true,
        "transform": {
            "decoratorVersion": "2022-03"
        }
    },
		"module": {
			"type": "commonjs",
		}
}
				`), os.ModePerm)

		if err == nil {
			shouldCleanup = true
		}
	}
	return cleanup
}

func GetCommandInfo(dirPath string, fromTest bool) (*CommandInfo, error) {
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
	target, driver, err := codegenapi.ResolveRuntime(cfg.Runtime, cfg.PostgresDriver)
	if err != nil {
		return nil, err
	}
	if !fromTest {
		target, driver, err = ProjectRuntime(dirPath, target, driver, cfg.Codegen.ExplicitImportExtensions)
		if err != nil {
			return nil, err
		}
	}
	return commandInfo(dirPath, fromTest, target, driver, cfg.Codegen.ExplicitImportExtensions), nil
}

// CommandForConfig keeps the schema reader, GraphQL scripts and generated
// exports on the same target already selected for this codegen invocation.
func CommandForConfig(cfg codegenapi.Config, fromTest bool) *CommandInfo {
	return commandInfo(cfg.GetAbsPathToRoot(), fromTest, cfg.Runtime(), cfg.PostgresDriver(), cfg.ExplicitImportExtensions())
}

func commandInfo(dirPath string, fromTest bool, target codegenapi.Runtime, driver codegenapi.PostgresDriver, explicit bool) *CommandInfo {
	env := os.Environ()
	runtime, postgresDriver := string(target), string(driver)
	cmdName := "ts-node"
	var cmdArgs []string
	useSwc := UseSwc()

	if target == codegenapi.RuntimeBun {
		cmdName = "bun"
		useSwc = false
	} else if explicit {
		// Resolve .js specifiers against TypeScript sources before emit.
		// Load the same hooks for project discovery and every codegen step.
		cmdName = "node"
		useSwc = false
		cmdArgs = []string{"--import", util.GetPathToScript("scripts/register_tsx.mjs", dirPath, fromTest, runtime)}
	} else {
		// no swc with tests right now because we need -r configured locally
		// we'll always use ts-node
		if fromTest {
			cmdArgs = []string{
				"--compiler-options",
				testingutils.DefaultCompilerOptions(),
				"--transpileOnly",
			}
		} else {
			cmdName = "ts-node-script"

			if useSwc {
				// if using swc, skip ts-node and use node directly
				// we're going to do: node -r @swc-node/register -r tsconfig-paths/register
				cmdName = "node"
				cmdArgs = append(
					cmdArgs,
					"-r",
					"@swc-node/register",
				)

				env = append(env, "SWCRC=true")
			} else {
				cmdArgs = append(cmdArgs, GetArgsForTsNodeScript(dirPath)...)
			}

			// for paths like src/ent/generated/types.ts
			cmdArgs = append(cmdArgs, "-r", GetTsconfigPaths())
		}
	}

	if useSwc {
		env = append(env, "ENABLE_SWC=true")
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
		UseSwc:  useSwc,
		Runtime: runtime,
	}
}

// ProjectRuntime reads only the launcher and driver. The schema reader owns
// interpretation of ent.config.ts, including imports and choice of file.
// Projects without a TypeScript config keep the existing YAML/env target.
func ProjectRuntime(dir string, launcher codegenapi.Runtime, driver codegenapi.PostgresDriver, explicit bool) (codegenapi.Runtime, codegenapi.PostgresDriver, error) {
	for _, name := range []string{"src/ent.config.ts", "ent.config.ts"} {
		if _, err := os.Stat(filepath.Join(dir, name)); os.IsNotExist(err) {
			continue
		} else if err != nil {
			return "", "", err
		}
		target, pg, err := readProjectRuntime(dir, launcher, launcher, driver, explicit)
		if err == nil {
			return target, pg, nil
		}
		// A TS project can require a different loader from the legacy YAML
		// target (e.g. a Bun ESM project on a machine with ts-node). Accept
		// the other loader only if the resolved config actually selects it.
		other := codegenapi.RuntimeBun
		if launcher == codegenapi.RuntimeBun {
			other = codegenapi.RuntimeNode
		}
		if target, pg, retryErr := readProjectRuntime(dir, other, launcher, driver, explicit); retryErr == nil && target == other {
			return target, pg, nil
		}
		return "", "", fmt.Errorf("reading %s: %w", name, err)
	}
	return launcher, driver, nil
}

func readProjectRuntime(dir string, launcher, defaultRuntime codegenapi.Runtime, driver codegenapi.PostgresDriver, explicit bool) (codegenapi.Runtime, codegenapi.PostgresDriver, error) {
	info := commandInfo(dir, false, launcher, driver, explicit)
	if info.UseSwc {
		defer info.MaybeSetupSwcrc(dir)()
	}
	script := util.GetPathToScript("scripts/read_runtime.ts", dir, false, info.Runtime)
	command := exec.Command(info.Name, append(info.Args, script)...)
	command.Dir = dir
	// Do not pass info.Env here. It contains synthesized defaults which
	// would mask the TypeScript settings we are trying to discover.
	if info.UseSwc {
		command.Env = append(os.Environ(), "SWCRC=true")
	}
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
