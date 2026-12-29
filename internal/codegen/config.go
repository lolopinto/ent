package codegen

import (
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/lolopinto/ent/internal/cmd"
	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/codepath"
	"github.com/lolopinto/ent/internal/devschema"
	"github.com/lolopinto/ent/internal/schema/change"
	"github.com/lolopinto/ent/internal/tsimport"
	"github.com/lolopinto/ent/ts"
	"gopkg.in/yaml.v3"
)

// Config is codegen info/config which is used to pass things
// down the line
type Config struct {
	runtime               Runtime
	postgresDriver        PostgresDriver
	relativePathToConfigs string
	importPathToConfigs   string
	importPathToModels    string
	importPathToRoot      string
	absPathToRoot         string
	absPathToConfigs      string
	config                *ConfigurableConfig
	debugMode             bool
	debugFilesMode        bool
	// writeAll, even if changes are valid, still write all the files
	writeAll bool
	// changes are valid
	useChanges    bool
	dummyWrite    bool
	changes       change.ChangeMap
	forcePrettier bool
	// keep track of changed ts files to pass to the formatter
	changedTSFilesMu sync.Mutex
	changedTSFiles   []string
}

type Runtime = codegenapi.Runtime

type PostgresDriver = codegenapi.PostgresDriver

const (
	RuntimeNode = codegenapi.RuntimeNode
	RuntimeBun  = codegenapi.RuntimeBun

	PostgresDriverPG  = codegenapi.PostgresDriverPG
	PostgresDriverBun = codegenapi.PostgresDriverBun
)

// Clone doesn't clone changes and changedTSFiles
func (cfg *Config) Clone() *Config {
	return &Config{
		runtime:               cfg.runtime,
		postgresDriver:        cfg.postgresDriver,
		relativePathToConfigs: cfg.relativePathToConfigs,
		importPathToConfigs:   cfg.importPathToConfigs,
		importPathToModels:    cfg.importPathToModels,
		importPathToRoot:      cfg.importPathToRoot,
		absPathToRoot:         cfg.absPathToRoot,
		absPathToConfigs:      cfg.absPathToConfigs,
		config:                cloneConfig(cfg.config),
		debugMode:             cfg.debugMode,
		writeAll:              cfg.writeAll,
		useChanges:            cfg.useChanges,
	}
}

func (cfg *Config) OverrideGraphQLMutationName(mutationName codegenapi.GraphQLMutationName) {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		codegen.DefaultGraphQLMutationName = mutationName
		return
	}
	cfg.config = &ConfigurableConfig{
		Codegen: &CodegenConfig{
			DefaultGraphQLMutationName: mutationName,
		},
	}
}

func normalizeRuntime(runtime string) Runtime {
	val, _ := codegenapi.ParseRuntimeValue(runtime)
	return val
}

func normalizePostgresDriver(driver string) PostgresDriver {
	val, _ := codegenapi.ParsePostgresDriverValue(driver)
	return val
}

func NewConfig(configPath, modulePath string) (*Config, error) {
	// TODO all this logic is dependent on passing "models/configs". TODO fix it
	rootPath, err := filepath.Abs(configPath)

	if err != nil {
		return nil, err
	}

	absPathToRoot := filepath.Join(rootPath, "..", "..")
	c, err := parseConfig(absPathToRoot)
	if err != nil {
		return nil, err
	}
	var runtime, driver string
	if c != nil {
		runtime, driver = c.Runtime, c.PostgresDriver
	}
	target, postgresDriver, err := codegenapi.ResolveRuntime(runtime, driver)
	if err != nil {
		return nil, err
	}
	var devSchemaCfg *devschema.Config
	if c != nil && c.DevSchema != nil {
		pruneEnabled := false
		pruneDays := 0
		if c.DevSchema.Prune != nil {
			pruneEnabled = c.DevSchema.Prune.Enabled
			pruneDays = c.DevSchema.Prune.Days
		}
		devSchemaCfg = &devschema.Config{
			Enabled:        c.DevSchema.Enabled,
			SchemaName:     c.DevSchema.SchemaName,
			IncludePublic:  c.DevSchema.IncludePublic,
			IgnoreBranches: c.DevSchema.IgnoreBranches,
			PruneEnabled:   pruneEnabled,
			PruneDays:      pruneDays,
		}
	} else {
		devSchemaCfg = &devschema.Config{}
	}
	if _, err := devschema.WriteStateFromConfig(devSchemaCfg, devschema.Options{
		RepoRoot:   absPathToRoot,
		SchemaPath: rootPath,
	}); err != nil {
		return nil, err
	}

	return &Config{
		runtime:               target,
		postgresDriver:        postgresDriver,
		relativePathToConfigs: configPath,
		absPathToRoot:         absPathToRoot,
		absPathToConfigs:      rootPath, // this is part to configs root but not root of dir TODO...
		importPathToRoot:      modulePath,
		importPathToConfigs:   filepath.Join(modulePath, configPath),
		importPathToModels:    filepath.Join(modulePath, "models"),
		config:                c,
	}, nil
}

func NewTestConfig(configPath, modulePath string, codegenCfg *CodegenConfig) (*Config, error) {
	cfg, err := NewConfig(configPath, modulePath)
	if err != nil {
		return nil, err
	}
	cfg.writeAll = true
	cfg.config = &ConfigurableConfig{
		Codegen: codegenCfg,
	}
	return cfg, nil
}

func (cfg *Config) SetDebugMode(debugMode bool) {
	cfg.debugMode = debugMode
}

func (cfg *Config) SetDebugFilesMode(debugFilesMode bool) {
	cfg.debugFilesMode = debugFilesMode
}

func (cfg *Config) SetWriteAll(writeAll bool) {
	cfg.writeAll = writeAll
}

func (cfg *Config) SetUseChanges(useChanges bool) {
	cfg.useChanges = useChanges
}

func (cfg *Config) SetChangeMap(changes change.ChangeMap) {
	cfg.changes = changes
}

// In rare scenarios, we can have UseChanges() and WriteAll() be true if
// ent.yml changed so that we can process deletes also
func (cfg *Config) UseChanges() bool {
	return cfg.useChanges
}

func (cfg *Config) WriteAllFiles() bool {
	return cfg.writeAll
}

func (cfg *Config) ChangeMap() change.ChangeMap {
	return cfg.changes
}

func (cfg *Config) DebugMode() bool {
	return cfg.debugMode
}

func (cfg *Config) DebugFilesMode() bool {
	return cfg.debugFilesMode
}

func (cfg *Config) OverrideImportPathToModels(importPath string) {
	cfg.importPathToModels = importPath
}

func (cfg *Config) GetQuotedImportPathToConfigs() string {
	return strconv.Quote(cfg.importPathToConfigs)
}

func (cfg *Config) GetImportPathToModels() string {
	return cfg.importPathToModels
}

func (cfg *Config) GetImportPathToGraphQL() string {
	return filepath.Join(cfg.importPathToRoot, "graphql")
}

func (cfg *Config) GetQuotedImportPathToModels() string {
	return strconv.Quote(cfg.importPathToModels)
}

func (cfg *Config) GetImportPathToRoot() string {
	return cfg.importPathToRoot
}

func (cfg *Config) GetRootPathToConfigs() string {
	return cfg.absPathToConfigs
}

func (cfg *Config) GetRelativePathToConfigs() string {
	return cfg.relativePathToConfigs
}

func (cfg *Config) GetAbsPathToRoot() string {
	return cfg.absPathToRoot
}

func (cfg *Config) getCodegenConfig() *CodegenConfig {
	if cfg.config != nil && cfg.config.Codegen != nil {
		return cfg.config.Codegen
	}
	return nil
}

func (cfg *Config) getDatabaseMigrationConfig() *DatabaseMigrationConfig {
	if cfg.config != nil && cfg.config.DatabaseMigration != nil {
		return cfg.config.DatabaseMigration
	}
	return nil
}

// LoadProjectRuntime runs only for TypeScript commands. Database maintenance
// commands can still use NewConfig without executing application code.
func (cfg *Config) LoadProjectRuntime() error {
	runtime, driver, err := cmd.ProjectRuntime(cfg.absPathToRoot, cfg.Runtime(), cfg.PostgresDriver(), cfg.ExplicitImportExtensions())
	if err != nil {
		return err
	}
	cfg.runtime, cfg.postgresDriver = runtime, driver
	return nil
}

func (cfg *Config) Runtime() codegenapi.Runtime {
	if cfg.runtime != "" {
		return cfg.runtime
	}
	if cfg.config != nil {
		return cfg.config.RuntimeValue()
	}
	return RuntimeNode
}

func (cfg *Config) PostgresDriver() codegenapi.PostgresDriver {
	if cfg.postgresDriver != "" {
		return cfg.postgresDriver
	}
	if cfg.config != nil {
		return cfg.config.PostgresDriverValue()
	}
	return PostgresDriverPG
}

func (cfg *Config) ExplicitImportExtensions() bool {
	codegen := cfg.getCodegenConfig()
	return codegen != nil && codegen.ExplicitImportExtensions
}

func (cfg *Config) ShouldUseRelativePaths() bool {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.RelativeImports || codegen.ExplicitImportExtensions
	}
	return false
}

func (cfg *Config) DisableBase64Encoding() bool {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.DisableBase64Encoding
	}
	return false
}

func (cfg *Config) Base64EncodeIDs() bool {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return !codegen.DisableBase64Encoding
	}
	return true
}

func (cfg *Config) GenerateNodeQuery() bool {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return !codegen.GenerateRootResolvers
	}
	return true
}

func (cfg *Config) GenerateRootResolvers() bool {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.GenerateRootResolvers
	}
	return false
}

func (cfg *Config) GetPathToSchemaFile() string {
	return path.Join(cfg.GetAbsPathToRoot(), ".ent/schema.json")
}

func (cfg *Config) GetPathToCustomSchemaFile() string {
	return path.Join(cfg.GetAbsPathToRoot(), ".ent/custom_schema.json")
}

func (cfg *Config) GetPathToBuildFile() string {
	return path.Join(cfg.GetAbsPathToRoot(), ".ent/build_info.yaml")
}

// used by golang
func (cfg *Config) AppendPathToModels(paths ...string) string {
	allPaths := append([]string{cfg.importPathToModels}, paths...)
	return filepath.Join(allPaths...)
}

// used by golang
func (cfg *Config) GetAbsPathToModels() string {
	return filepath.Join(cfg.absPathToConfigs, "..")
}

// used by golang
func (cfg *Config) GetAbsPathToGraphQL() string {
	return filepath.Join(cfg.absPathToRoot, "graphql")
}

func (cfg *Config) AddChangedFile(filePath string) {
	if strings.HasSuffix(filePath, ".ts") {
		cfg.changedTSFilesMu.Lock()
		defer cfg.changedTSFilesMu.Unlock()
		cfg.changedTSFiles = append(cfg.changedTSFiles, filePath)
	}
}

func (cfg *Config) GetChangedTSFiles() []string {
	cfg.changedTSFilesMu.Lock()
	defer cfg.changedTSFilesMu.Unlock()
	return append([]string(nil), cfg.changedTSFiles...)
}

func (cfg *Config) GetCustomGraphQLJSONPath() string {
	if cfg.config == nil {
		return ""
	}
	return cfg.config.CustomGraphQLJSONPath
}

func (cfg *Config) GetDynamicScriptCustomGraphQLJSONPath() string {
	if cfg.config == nil {
		return ""
	}
	return cfg.config.DynamicScriptCustomGraphQLJSONPath
}

func (cfg *Config) DummyWrite() bool {
	return cfg.dummyWrite
}

func (cfg *Config) HasPrettierConfig() bool {
	return cfg.config != nil &&
		cfg.config.Codegen != nil &&
		cfg.config.Codegen.Prettier != nil
}

func (cfg *Config) UsePrettierFormatter() bool {
	return cfg.forcePrettier || cfg.HasPrettierConfig()
}

// Biome requires a file path. Only materialize the embedded default for the
// duration of the formatter invocation, outside the consumer's source tree.
func (cfg *Config) biomeConfigPath() (string, func(), error) {
	for _, name := range []string{"biome.json", "biome.jsonc"} {
		p := filepath.Join(cfg.GetAbsPathToRoot(), name)
		fi, err := os.Stat(p)
		if err == nil && !fi.IsDir() {
			return p, func() {}, nil
		}
		if err != nil && !os.IsNotExist(err) {
			return "", nil, err
		}
	}

	dir, err := os.MkdirTemp("", "tsent-biome-*")
	if err != nil {
		return "", nil, err
	}
	cleanup := func() { os.RemoveAll(dir) }
	p := filepath.Join(dir, "biome.json")
	if err := os.WriteFile(p, []byte(ts.DefaultBiomeConfig()), 0600); err != nil {
		cleanup()
		return "", nil, err
	}
	return p, cleanup, nil
}

func (cfg *Config) SetDummyWrite(val bool) {
	cfg.dummyWrite = val
}

func init() {
	impPkg = &ImportPackage{
		PackagePath:        codepath.Package,
		AuthPackagePath:    codepath.AuthPackage,
		ActionPackagePath:  codepath.ActionPackage,
		SchemaPackagePath:  codepath.SchemaPackage,
		GraphQLPackagePath: codepath.GraphQLPackage,
		InternalImportPath: codepath.GetInternalImportPath(),
		ExternalImportPath: codepath.GetExternalImportPath(),
		TypesImportPath:    codepath.GetTypesImportPath(),
	}
}

var impPkg *ImportPackage

func (cfg *Config) GetImportPackage() *ImportPackage {
	return impPkg
}

func (cfg *Config) GetDefaultActionPolicy() *PrivacyConfig {
	if codegen := cfg.getCodegenConfig(); codegen != nil && codegen.DefaultActionPolicy != nil {
		return codegen.DefaultActionPolicy
	}
	return &PrivacyConfig{
		Path:       codepath.Package,
		PolicyName: "AllowIfViewerHasIdentityPrivacyPolicy",
	}
}

func (cfg *Config) GetDefaultEntPolicy() *PrivacyConfig {
	if codegen := cfg.getCodegenConfig(); codegen != nil && codegen.DefaultEntPolicy != nil {
		return codegen.DefaultEntPolicy
	}
	return &PrivacyConfig{
		Path:       codepath.Package,
		PolicyName: "AllowIfViewerPrivacyPolicy",
	}
}

func (cfg *Config) DisableGraphQLRoot() bool {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.DisableGraphQLRoot
	}

	return false
}

func (cfg *Config) GeneratedHeader() string {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.GeneratedHeader
	}
	return ""
}

func (cfg *Config) DefaultGraphQLMutationName() codegenapi.GraphQLMutationName {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		if codegen.DefaultGraphQLMutationName != "" {
			return codegen.DefaultGraphQLMutationName
		}
	}
	return codegenapi.NounVerb
}

func (cfg *Config) DefaultGraphQLFieldFormat() codegenapi.GraphQLFieldFormat {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		if codegen.DefaultGraphQLFieldFormat != "" {
			return codegen.DefaultGraphQLFieldFormat
		}
	}
	return codegenapi.LowerCamelCase
}

func (cfg *Config) SchemaSQLFilePath() string {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.SchemaSQLFilePath
	}
	return ""
}

func (cfg *Config) SubscriptionType() *codegenapi.ImportedObject {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.SubscriptionType
	}
	return nil
}

func (cfg *Config) DatabaseToCompareTo() string {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.DatabaseToCompareTo
	}
	return ""
}

func (cfg *Config) DevSchema() *DevSchemaConfig {
	if cfg.config != nil {
		return cfg.config.DevSchema
	}
	return nil
}

func (cfg *Config) FieldPrivacyEvaluated() codegenapi.FieldPrivacyEvaluated {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		if codegen.DefaultGraphQLFieldFormat != "" {
			return codegen.FieldPrivacyEvaluated
		}
	}
	return codegenapi.OnDemand
}

func (cfg *Config) GetTemplatizedViewer() *codegenapi.ImportedObject {
	if codegen := cfg.getCodegenConfig(); codegen != nil && codegen.TemplatizedViewer != nil {
		return codegen.TemplatizedViewer
	}
	return &codegenapi.ImportedObject{
		Path: codepath.Package,
		Name: "Viewer",
	}
}

func (cfg *Config) GetAssocEdgePath() *codegenapi.ImportedObject {
	if codegen := cfg.getCodegenConfig(); codegen != nil && codegen.CustomAssocEdgePath != nil {
		return codegen.CustomAssocEdgePath
	}
	return &codegenapi.ImportedObject{
		Path: codepath.Package,
		Name: "AssocEdge",
	}
}

func (cfg *Config) GetGlobalSchemaImportPath() string {
	if cfg.config != nil {
		if cfg.config.GlobalSchemaPath != "" {
			return filepath.Join("src/schema", strings.Trim(cfg.config.GlobalSchemaPath, ".ts"))
		}
	}
	return "src/schema/__global__schema"
}

func (cfg *Config) GetGlobalImportPath() *tsimport.ImportPath {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		path := codegen.GlobalImportPath
		if path != "" {
			return &tsimport.ImportPath{
				ImportPath: path,
				SideEffect: true,
			}
		}
	}
	return nil
}

func (cfg *Config) GetUserOverridenFiles() map[string]bool {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.GetUserOverridenFiles()
	}
	return nil
}

func (cfg *Config) TransformDeleteMethod() string {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		if codegen.TransformDeleteMethod != "" {
			return codegen.TransformDeleteMethod
		}
	}
	return "saveWithoutTransform"
}

func (cfg *Config) TransformDeleteMethodX() string {
	return fmt.Sprintf("%sX", cfg.TransformDeleteMethod())
}

func (cfg *Config) TransformLoadMethod() string {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		if codegen.TransformLoadMethod != "" {
			return codegen.TransformLoadMethod
		}
	}
	return "loadNoTransform"
}

func (cfg *Config) TransformLoadMethodX() string {
	return fmt.Sprintf("%sX", cfg.TransformLoadMethod())
}

func (cfg *Config) CustomSQLInclude() []string {
	if dbMigration := cfg.getDatabaseMigrationConfig(); dbMigration != nil {
		return dbMigration.CustomSQLInclude
	}
	return nil
}

func (cfg *Config) CustomSQLExclude() []string {
	if dbMigration := cfg.getDatabaseMigrationConfig(); dbMigration != nil {
		return dbMigration.CustomSQLExclude
	}
	return nil
}

func (cfg *Config) DisableDefaultExportForActions() bool {
	if codegen := cfg.getCodegenConfig(); codegen != nil {
		return codegen.DisableDefaultExportForActions
	}
	return false
}

const DEFAULT_PRETTIER_GLOB = "src/**/*.ts"
const PRETTIER_FILE_CHUNKS = 20

// options: https://prettier.io/docs/en/options.html
var defaultArgs = []string{
	"--trailing-comma", "all",
	"--quote-props", "consistent",
	"--parser", "typescript",
	"--end-of-line", "lf",
}

func (cfg *Config) getPrettierArgs() [][]string {
	changedTSFiles := cfg.GetChangedTSFiles()
	// nothing to do here
	if cfg.useChanges && len(changedTSFiles) == 0 {
		return nil
	}

	glob := DEFAULT_PRETTIER_GLOB
	args := defaultArgs

	if cfg.config != nil && cfg.config.Codegen != nil && cfg.config.Codegen.Prettier != nil {
		prettier := cfg.config.Codegen.Prettier

		if prettier.Glob != "" {
			glob = prettier.Glob
		}
		if prettier.Custom {
			args = []string{}
		}
	}

	// if writeAll, break into src/ent/**/*.ts and src/graphql/**/*.ts
	if cfg.writeAll {
		return [][]string{
			append(args, "--write", "src/ent/**/*.ts"),
			append(args, "--write", "src/graphql/**/*.ts"),
		}
	}

	if !cfg.useChanges {
		return [][]string{
			append(args, "--write", glob),
		}
	}

	// else break up into chunks and run each on its own

	var ret [][]string
	l := len(changedTSFiles)
	iters := l / PRETTIER_FILE_CHUNKS
	if l%PRETTIER_FILE_CHUNKS > 0 {
		iters++
	}
	for i := 0; i < iters; i++ {
		start := i * PRETTIER_FILE_CHUNKS
		var files []string
		end := start + PRETTIER_FILE_CHUNKS
		if end > l {
			files = changedTSFiles[start:]
		} else {
			files = changedTSFiles[start:end]
		}
		curr := append(args, "--write")
		curr = append(curr, files...)
		ret = append(ret, curr)
	}
	return ret
}

// ImportPackage refers to TypeScript paths of what needs to be generated for imports
type ImportPackage struct {
	PackagePath        string
	AuthPackagePath    string
	ActionPackagePath  string
	SchemaPackagePath  string
	GraphQLPackagePath string
	InternalImportPath string
	ExternalImportPath string
	TypesImportPath    string
}

func parseConfig(absPathToRoot string) (*ConfigurableConfig, error) {
	paths := []string{
		"ent.yml",
		"src/ent.yml",
		"src/graphql/ent.yml",
	}
	for _, p := range paths {
		p = filepath.Join(absPathToRoot, p)
		fi, err := os.Stat(p)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if fi.IsDir() {
			return nil, fmt.Errorf("%s is a directory", p)
		}
		f, err := os.Open(p)
		if err != nil {
			return nil, fmt.Errorf("error opening file: %w", err)
		}
		b, err := io.ReadAll(f)
		if err != nil {
			return nil, err
		}
		var c ConfigurableConfig
		if err := yaml.Unmarshal(b, &c); err != nil {
			return nil, err
		}
		if _, err := codegenapi.ParseRuntimeValue(c.Runtime); err != nil {
			return nil, err
		}
		if _, err := codegenapi.ParsePostgresDriverValue(c.PostgresDriver); err != nil {
			return nil, err
		}
		if c.Codegen != nil {
			c.Codegen.init()
		}
		return &c, nil
	}
	return nil, nil
}

func ReadConfig(absPathToRoot string) (*ConfigurableConfig, error) {
	return parseConfig(absPathToRoot)
}

type ConfigurableConfig struct {
	Codegen                            *CodegenConfig           `yaml:"codegen"`
	DatabaseMigration                  *DatabaseMigrationConfig `yaml:"databaseMigration"`
	DevSchema                          *DevSchemaConfig         `yaml:"devSchema"`
	Runtime                            string                   `yaml:"runtime"`
	PostgresDriver                     string                   `yaml:"postgresDriver"`
	CustomGraphQLJSONPath              string                   `yaml:"customGraphQLJSONPath"`
	DynamicScriptCustomGraphQLJSONPath string                   `yaml:"dynamicScriptCustomGraphQLJSONPath"`
	GlobalSchemaPath                   string                   `yaml:"globalSchemaPath"`
}

func (cfg *ConfigurableConfig) Clone() *ConfigurableConfig {
	return &ConfigurableConfig{
		Codegen:                            cloneCodegen(cfg.Codegen),
		DatabaseMigration:                  cloneDatabaseMigration(cfg.DatabaseMigration),
		DevSchema:                          cloneDevSchema(cfg.DevSchema),
		Runtime:                            cfg.Runtime,
		PostgresDriver:                     cfg.PostgresDriver,
		CustomGraphQLJSONPath:              cfg.CustomGraphQLJSONPath,
		DynamicScriptCustomGraphQLJSONPath: cfg.DynamicScriptCustomGraphQLJSONPath,
		GlobalSchemaPath:                   cfg.GlobalSchemaPath,
	}
}

func (cfg *ConfigurableConfig) RuntimeValue() Runtime {
	if cfg == nil {
		return RuntimeNode
	}
	return normalizeRuntime(cfg.Runtime)
}

func (cfg *ConfigurableConfig) PostgresDriverValue() PostgresDriver {
	if cfg == nil {
		return PostgresDriverPG
	}
	return normalizePostgresDriver(cfg.PostgresDriver)
}

func cloneConfig(cfg *ConfigurableConfig) *ConfigurableConfig {
	if cfg == nil {
		return nil
	}
	return cfg.Clone()
}

type CodegenConfig struct {
	DefaultEntPolicy               *PrivacyConfig                   `yaml:"defaultEntPolicy"`
	DefaultActionPolicy            *PrivacyConfig                   `yaml:"defaultActionPolicy"`
	Prettier                       *PrettierConfig                  `yaml:"prettier"`
	ExplicitImportExtensions       bool                             `yaml:"explicitImportExtensions"`
	RelativeImports                bool                             `yaml:"relativeImports"`
	DisableGraphQLRoot             bool                             `yaml:"disableGraphQLRoot"`
	GeneratedHeader                string                           `yaml:"generatedHeader"`
	DisableBase64Encoding          bool                             `yaml:"disableBase64Encoding"`
	GenerateRootResolvers          bool                             `yaml:"generateRootResolvers"`
	DefaultGraphQLMutationName     codegenapi.GraphQLMutationName   `yaml:"defaultGraphQLMutationName"`
	DefaultGraphQLFieldFormat      codegenapi.GraphQLFieldFormat    `yaml:"defaultGraphQLFieldFormat"`
	SchemaSQLFilePath              string                           `yaml:"schemaSQLFilePath"`
	SubscriptionType               *codegenapi.ImportedObject       `yaml:"subscriptionType"`
	DatabaseToCompareTo            string                           `yaml:"databaseToCompareTo"`
	FieldPrivacyEvaluated          codegenapi.FieldPrivacyEvaluated `yaml:"fieldPrivacyEvaluated"`
	TemplatizedViewer              *codegenapi.ImportedObject       `yaml:"templatizedViewer"`
	CustomAssocEdgePath            *codegenapi.ImportedObject       `yaml:"customAssocEdgePath"`
	GlobalImportPath               string                           `yaml:"globalImportPath"`
	UserOverridenFiles             []string                         `yaml:"userOverridenFiles"`
	userOverridenFiles             map[string]bool
	TransformDeleteMethod          string `yaml:"transformDeleteMethod"`
	TransformLoadMethod            string `yaml:"transformLoadMethod"`
	DisableDefaultExportForActions bool   `yaml:"disableDefaultExportForActions"`
}

func cloneCodegen(cfg *CodegenConfig) *CodegenConfig {
	if cfg == nil {
		return nil
	}
	return cfg.Clone()
}

func cloneDatabaseMigration(cfg *DatabaseMigrationConfig) *DatabaseMigrationConfig {
	if cfg == nil {
		return nil
	}
	return cfg.Clone()
}

func cloneDevSchema(cfg *DevSchemaConfig) *DevSchemaConfig {
	if cfg == nil {
		return nil
	}
	return cfg.Clone()
}

func (cfg *CodegenConfig) Clone() *CodegenConfig {
	return &CodegenConfig{
		DefaultEntPolicy:               clonePrivacyConfig(cfg.DefaultEntPolicy),
		DefaultActionPolicy:            clonePrivacyConfig(cfg.DefaultActionPolicy),
		Prettier:                       clonePrettierConfig(cfg.Prettier),
		RelativeImports:                cfg.RelativeImports,
		ExplicitImportExtensions:       cfg.ExplicitImportExtensions,
		DisableGraphQLRoot:             cfg.DisableGraphQLRoot,
		GeneratedHeader:                cfg.GeneratedHeader,
		DisableBase64Encoding:          cfg.DisableBase64Encoding,
		GenerateRootResolvers:          cfg.GenerateRootResolvers,
		DefaultGraphQLMutationName:     cfg.DefaultGraphQLMutationName,
		DefaultGraphQLFieldFormat:      cfg.DefaultGraphQLFieldFormat,
		SchemaSQLFilePath:              cfg.SchemaSQLFilePath,
		SubscriptionType:               cfg.SubscriptionType,
		DatabaseToCompareTo:            cfg.DatabaseToCompareTo,
		FieldPrivacyEvaluated:          cfg.FieldPrivacyEvaluated,
		TemplatizedViewer:              cloneImportedObject(cfg.TemplatizedViewer),
		CustomAssocEdgePath:            cloneImportedObject(cfg.CustomAssocEdgePath),
		GlobalImportPath:               cfg.GlobalImportPath,
		UserOverridenFiles:             cfg.UserOverridenFiles,
		userOverridenFiles:             cfg.userOverridenFiles,
		TransformDeleteMethod:          cfg.TransformDeleteMethod,
		TransformLoadMethod:            cfg.TransformLoadMethod,
		DisableDefaultExportForActions: cfg.DisableDefaultExportForActions,
	}
}

func (c *CodegenConfig) init() {
	c.userOverridenFiles = make(map[string]bool)
	for _, f := range c.UserOverridenFiles {
		c.userOverridenFiles[f] = true
	}
}

func (c *CodegenConfig) GetUserOverridenFiles() map[string]bool {
	return c.userOverridenFiles
}

func clonePrivacyConfig(cfg *PrivacyConfig) *PrivacyConfig {
	if cfg == nil {
		return nil
	}
	return cfg.Clone()
}

type PrivacyConfig struct {
	Path       string `yaml:"path"`
	PolicyName string `yaml:"policyName"`
	Class      bool   `yaml:"class"`
}

func (cfg *PrivacyConfig) Clone() *PrivacyConfig {
	return &PrivacyConfig{
		Path:       cfg.Path,
		PolicyName: cfg.PolicyName,
		Class:      cfg.Class,
	}
}

func cloneImportedObject(cfg *codegenapi.ImportedObject) *codegenapi.ImportedObject {
	if cfg == nil {
		return nil
	}
	return cfg.Clone()
}

func clonePrettierConfig(cfg *PrettierConfig) *PrettierConfig {
	if cfg == nil {
		return nil
	}
	return cfg.Clone()
}

type PrettierConfig struct {
	Custom bool   `yaml:"custom"`
	Glob   string `yaml:"glob"`
}

func (cfg *PrettierConfig) Clone() *PrettierConfig {
	return &PrettierConfig{
		Custom: cfg.Custom,
		Glob:   cfg.Glob,
	}
}

type DatabaseMigrationConfig struct {
	CustomSQLInclude []string `yaml:"customSQLInclude"`
	CustomSQLExclude []string `yaml:"customSQLExclude"`
}

func (cfg *DatabaseMigrationConfig) Clone() *DatabaseMigrationConfig {
	return &DatabaseMigrationConfig{
		CustomSQLInclude: cfg.CustomSQLInclude,
		CustomSQLExclude: cfg.CustomSQLExclude,
	}
}

type DevSchemaConfig struct {
	Enabled        bool                  `yaml:"enabled"`
	SchemaName     string                `yaml:"schemaName"`
	IncludePublic  bool                  `yaml:"includePublic"`
	IgnoreBranches []string              `yaml:"ignoreBranches"`
	Prune          *DevSchemaPruneConfig `yaml:"prune"`
}

func (cfg *DevSchemaConfig) Clone() *DevSchemaConfig {
	if cfg == nil {
		return nil
	}
	return &DevSchemaConfig{
		Enabled:        cfg.Enabled,
		SchemaName:     cfg.SchemaName,
		IncludePublic:  cfg.IncludePublic,
		IgnoreBranches: cfg.IgnoreBranches,
		Prune:          cloneDevSchemaPrune(cfg.Prune),
	}
}

type DevSchemaPruneConfig struct {
	Enabled bool `yaml:"enabled"`
	Days    int  `yaml:"days"`
}

func cloneDevSchemaPrune(cfg *DevSchemaPruneConfig) *DevSchemaPruneConfig {
	if cfg == nil {
		return nil
	}
	return &DevSchemaPruneConfig{
		Enabled: cfg.Enabled,
		Days:    cfg.Days,
	}
}
