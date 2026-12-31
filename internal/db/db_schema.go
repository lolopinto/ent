package db

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"

	"github.com/lolopinto/ent/ent"
	"github.com/lolopinto/ent/internal/auto_schema"
	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/edge"
	"github.com/lolopinto/ent/internal/enttype"
	"github.com/lolopinto/ent/internal/file"
	"github.com/lolopinto/ent/internal/names"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"

	"github.com/lolopinto/ent/ent/config"
	"github.com/lolopinto/ent/internal/field"
	"github.com/lolopinto/ent/internal/schema"
)

//go:embed db_schema.tmpl
var templates embed.FS

type Step struct {
	db *dbSchema
}

func (s *Step) Name() string {
	return "db"
}

func (s *Step) PreProcessData(processor *codegen.Processor) error {
	// generate python schema file and then make changes to underlying db
	db := newDBSchema(processor.Schema, processor.Config)
	s.db = db

	// need to do this before schema.py is written so it's being done in pre-process
	db.before = checkDBFilesInfo(processor.Config)

	return db.processSchema(processor.Config)
}

func (s *Step) ProcessData(processor *codegen.Processor) error {
	if s.db == nil {
		return errors.New("weirdness. dbSchema is nil when it shouldn't be")
	}
	// no changes and we should use changes, nothing to do
	if processor.NoDBChanges() && processor.Config.UseChanges() {
		return nil
	}

	return s.db.makeDBChanges(processor)
}

var _ codegen.Step = &Step{}

type dbTable struct {
	Columns         []*dbColumn
	Constraints     []dbConstraint
	TableName       string
	QuotedTableName string
}

type dbColumn struct {
	EntFieldName string
	DBColName    string
	DBType       string
	extraParts   []string
}

func (col *dbColumn) getColString() string {
	parts := []string{strconv.Quote(col.DBColName), col.DBType}
	parts = append(parts, col.extraParts...)
	return strings.Join(parts, ", ")
}

func (col *dbColumn) getLineInTable() string {
	return fmt.Sprintf("sa.Column(%s)", col.getColString())
}

type dbConstraint interface {
	getConstraintString() string
}

type colBasedConstraint interface {
	getName() string
	getConstraintMethod() string
	getColumns() []*dbColumn
}

func getConstraintString(constraint colBasedConstraint) string {
	var formattedStrParts []string
	formattedObjs := []interface{}{constraint.getConstraintMethod()}

	for _, col := range constraint.getColumns() {
		// append all the %s we need for the names of the col in the formatted string
		formattedStrParts = append(formattedStrParts, "%s")

		// add quoted strings in order so we list the names of the columns in the call to sa.UniqueConstraint
		formattedObjs = append(formattedObjs, strconv.Quote(col.DBColName))
	}

	// add the name to the end of the list of formatted objs
	formattedObjs = append(formattedObjs, strconv.Quote(constraint.getName()))

	formattedStr := "%s(" + strings.Join(formattedStrParts, ", ") + ", name=%s)"
	return fmt.Sprintf(
		formattedStr,
		formattedObjs...,
	)
}

type primaryKeyConstraint struct {
	dbColumns []*dbColumn
	tableName string
	name      string
}

func (constraint *primaryKeyConstraint) getConstraintString() string {
	return getConstraintString(constraint)
}

func (constraint *primaryKeyConstraint) getName() string {
	if constraint.name != "" {
		return constraint.name
	}
	return base.GetPrimaryKeyName(constraint.tableName, getNamesFromColumns(constraint.dbColumns)...)
}

func (constraint *primaryKeyConstraint) getConstraintMethod() string {
	return "sa.PrimaryKeyConstraint"
}

func (constraint *primaryKeyConstraint) getColumns() []*dbColumn {
	return constraint.dbColumns
}

type foreignKeyConstraint struct {
	tableName     string
	name          string
	columns       []*dbColumn
	fkeyTableName string
	fkeyColumns   []*dbColumn
	onDelete      string
}

func (constraint *foreignKeyConstraint) getConstraintString() string {
	onDelete := constraint.onDelete
	if onDelete == "" {
		onDelete = "CASCADE"
	}

	var colParts []string
	for _, col := range constraint.columns {
		colParts = append(colParts, strconv.Quote(col.DBColName))
	}
	cols := strings.Join(colParts, ",")

	var fkeyColParts []string
	for _, fkeyCol := range constraint.fkeyColumns {
		fkeyColParts = append(
			fkeyColParts,
			strconv.Quote(strings.Join([]string{constraint.fkeyTableName, fkeyCol.DBColName}, ".")),
		)
	}
	fkeyCols := strings.Join(fkeyColParts, ",")

	return fmt.Sprintf(
		//    sa.ForeignKeyConstraint(['account_id'], ['accounts.id'], name="contacts_account_id_fkey", ondelete="CASCADE"),
		"sa.ForeignKeyConstraint([%s], [%s], name=%s, ondelete=%s)",
		cols,
		fkeyCols,
		strconv.Quote(constraint.name),
		strconv.Quote(onDelete),
	)
}

func getNamesFromColumns(cols []*dbColumn) []string {
	ret := make([]string, len(cols))
	for idx, col := range cols {
		ret[idx] = col.DBColName
	}
	return ret
}

type uniqueConstraint struct {
	dbColumns []*dbColumn
	tableName string
	name      string
}

func (constraint *uniqueConstraint) getConstraintString() string {
	return getConstraintString(constraint)
}

func (constraint *uniqueConstraint) getName() string {
	if constraint.name != "" {
		return constraint.name
	}
	return base.GetUniqueKeyName(constraint.tableName, getNamesFromColumns(constraint.dbColumns)...)
}

func (constraint *uniqueConstraint) getConstraintMethod() string {
	return "sa.UniqueConstraint"
}

func (constraint *uniqueConstraint) getColumns() []*dbColumn {
	return constraint.dbColumns
}

type indexConstraint struct {
	dbColumns    []*dbColumn
	tableName    string
	unique       bool
	name         string
	indexType    input.IndexType
	concurrently bool
	where        string
	ops          map[string]string
	indexParams  map[string]interface{}
}

func (constraint *indexConstraint) getInfo() (string, []string) {
	idxNameParts := []string{
		constraint.tableName,
	}
	var colNames []string
	for _, col := range constraint.dbColumns {
		idxNameParts = append(idxNameParts, col.DBColName)
		colNames = append(colNames, strconv.Quote(col.DBColName))
	}

	idxName := constraint.name
	if idxName == "" {
		idxNameParts = append(idxNameParts, "idx")
		idxName = names.ToDBColumn(idxNameParts...)
	}

	return strconv.Quote(idxName), colNames
}

func (constraint *indexConstraint) getNameForValidation() string {
	idxName := constraint.name
	if idxName != "" {
		return idxName
	}
	idxNameParts := []string{
		constraint.tableName,
	}
	for _, col := range constraint.dbColumns {
		idxNameParts = append(idxNameParts, col.DBColName)
	}
	idxNameParts = append(idxNameParts, "idx")
	return names.ToDBColumn(idxNameParts...)
}

func (constraint *indexConstraint) getConstraintString() string {
	quotedName, quotedColNames := constraint.getInfo()

	args := []string{quotedName}
	args = append(args, quotedColNames...)
	if constraint.unique {
		args = append(args, "unique=True")
	}
	if constraint.indexType != "" {
		args = append(args, fmt.Sprintf("postgresql_using=%s", strconv.Quote(string(constraint.indexType))))
	}
	if len(constraint.ops) > 0 {
		args = append(args, fmt.Sprintf("postgresql_ops=%s", getStringMapDict(constraint.ops)))
	}
	if len(constraint.indexParams) > 0 {
		args = append(args, fmt.Sprintf("postgresql_with=%s", getInterfaceMapDict(constraint.indexParams)))
	}
	if constraint.concurrently {
		args = append(args, "postgresql_concurrently=True")
	}
	if constraint.where != "" {
		args = append(args, fmt.Sprintf("postgresql_where=sa.text(%s)", strconv.Quote(constraint.where)))
		args = append(args, fmt.Sprintf("sqlite_where=sa.text(%s)", strconv.Quote(constraint.where)))
	}

	return fmt.Sprintf(
		"sa.Index(%s)", strings.Join(args, ", "),
	)
}

type fullTextConstraint struct {
	*indexConstraint
	fullText *input.FullText
}

func getSearchConfigFromIndex(fullText *input.FullText) string {
	if fullText.LanguageColumn == "" {
		return fmt.Sprintf("'%s'", fullText.Language)
	} else {
		return fmt.Sprintf("%s::regconfig", fullText.LanguageColumn)
	}
}

func getPostgresUsingInternals(fullText *input.FullText, cols []string, weights *input.FullTextWeight) string {
	searchConfig := getSearchConfigFromIndex(fullText)

	if weights.HasWeights() {
		used := make(map[string]bool)
		parts := []string{}
		processWeights := func(weights []string, weight string) {
			for _, col := range weights {
				used[col] = true
				parts = append(parts,
					fmt.Sprintf(
						"setweight(to_tsvector(%s, coalesce(%s, '')), '%s')",
						searchConfig,
						col,
						weight,
					),
				)
			}
		}
		processWeights(weights.A, "A")
		processWeights(weights.B, "B")
		processWeights(weights.C, "C")
		processWeights(weights.D, "D")

		for _, col := range cols {
			if used[col] {
				continue
			}
			parts = append(parts,
				fmt.Sprintf(
					"to_tsvector(%s, coalesce(%s, ''))",
					searchConfig,
					col,
				),
			)
		}

		return fmt.Sprintf(
			"(%s)",
			strings.Join(parts, " || "),
		)

	}

	parts := make([]string, len(cols))
	for idx, col := range cols {
		parts[idx] = fmt.Sprintf("coalesce(%s, '')", col)
	}

	return fmt.Sprintf(
		"to_tsvector(%s, %s)",
		searchConfig,
		strings.Join(parts, " || ' ' || "),
	)
}

func (constraint *fullTextConstraint) getConstraintString() string {
	quotedName, quotedColNames := constraint.getInfo()
	postgresql_using := "gin"

	fullText := constraint.fullText
	if fullText.IndexType != "" {
		postgresql_using = string(constraint.fullText.IndexType)
	}

	// simple just use sa.Index since that works
	if fullText.GeneratedColumnName != "" {
		args := []string{
			quotedName,
			strconv.Quote(fullText.GeneratedColumnName),
			fmt.Sprintf("postgresql_using='%s'", postgresql_using),
		}
		if constraint.concurrently {
			args = append(args, "postgresql_concurrently=True")
		}
		if constraint.where != "" {
			args = append(args, fmt.Sprintf("postgresql_where=sa.text(%s)", strconv.Quote(constraint.where)))
			args = append(args, fmt.Sprintf("sqlite_where=sa.text(%s)", strconv.Quote(constraint.where)))
		}
		return fmt.Sprintf(
			"sa.Index(%s)", strings.Join(args, ", "),
		)
	}

	// ignore weights for now
	if fullText.Weights != nil && fullText.Weights.HasWeights() {
		panic("don't support weights when there's no generated column name")
	}

	cols := make([]string, len(constraint.dbColumns))
	for i, col := range constraint.dbColumns {
		cols[i] = col.DBColName
	}
	// if we ever support weights here, need to transform to db names
	postgresql_using_internals := getPostgresUsingInternals(constraint.fullText, cols, &input.FullTextWeight{})

	kvPairs := []string{
		getKVPair("postgresql_using", strconv.Quote(postgresql_using)),
		getKVPair("postgresql_using_internals", strconv.Quote(postgresql_using_internals)),
	}
	if len(quotedColNames) == 1 {
		kvPairs = append(kvPairs,
			getKVPair("column", quotedColNames[0]))
	} else {
		kvPairs = append(kvPairs,
			getKVPair("columns", fmt.Sprintf("[%s]", strings.Join(quotedColNames, ", "))))
	}
	if constraint.concurrently {
		kvPairs = append(kvPairs, getKVPair("postgresql_concurrently", "True"))
	}
	if constraint.where != "" {
		kvPairs = append(kvPairs, getKVPair("postgresql_where", strconv.Quote(constraint.where)))
	}
	return fmt.Sprintf("FullTextIndex(%s, info=%s)", quotedName, getKVDict(kvPairs))
}

type checkConstraint struct {
	name      string
	condition string
}

func (constraint *checkConstraint) getConstraintString() string {
	return fmt.Sprintf("sa.CheckConstraint(%s, %s)", strconv.Quote(constraint.condition), strconv.Quote(constraint.name))
}

func newDBSchema(schema *schema.Schema, cfg codegenapi.Config) *dbSchema {
	configTableMap := make(map[string]*dbTable)
	tableMap := make(map[string]*dbTable)
	return &dbSchema{
		schema:         schema,
		configTableMap: configTableMap,
		tableMap:       tableMap,
		cfg:            cfg,
	}
}

type dbSchema struct {
	Tables         []*dbTable
	schema         *schema.Schema
	configTableMap map[string]*dbTable
	tableMap       map[string]*dbTable
	cfg            codegenapi.Config
	before         *dbFileInfo
	references     map[schema.ExtensionReference]bool
}

func (s *dbSchema) validateConstraintName(tableName string, constraint dbConstraint) error {
	var name string
	switch c := constraint.(type) {
	case *primaryKeyConstraint:
		name = c.getName()
	case *uniqueConstraint:
		name = c.getName()
	case *foreignKeyConstraint:
		name = c.name
	case *indexConstraint:
		name = c.getNameForValidation()
	case *fullTextConstraint:
		name = c.indexConstraint.getNameForValidation()
	case *checkConstraint:
		name = c.name
	}
	if name == "" {
		return nil
	}
	if len(name) > names.PostgresIdentifierMaxLen {
		return fmt.Errorf(
			"identifier %q exceeds maximum length of %d characters (table %s)",
			name,
			names.PostgresIdentifierMaxLen,
			tableName,
		)
	}
	return nil
}

func (s *dbSchema) getTableForNode(nodeData *schema.NodeData) *dbTable {
	table := s.configTableMap[nodeData.EntConfigName]
	if table != nil {
		return table
	}

	// create and store in map if it doesn't exit
	table = s.createTableForNode(nodeData)
	s.configTableMap[nodeData.EntConfigName] = table
	return table
}

func (s *dbSchema) createTableForNode(nodeData *schema.NodeData) *dbTable {
	var columns []*dbColumn
	colMap := make(map[string]*dbColumn)
	var constraints []dbConstraint

	for _, f := range nodeData.FieldInfo.AllFields() {
		if !f.CreateDBColumn() {
			continue
		}
		column := s.getColumnInfoForField(f, nodeData, &constraints)
		columns = append(columns, column)
		colMap[column.EntFieldName] = column
	}

	for _, index := range nodeData.Indices {
		column := s.getGeneratedColumnFromIndex(nodeData, index, colMap)
		if column == nil {
			continue
		}
		columns = append(columns, column)
	}

	return &dbTable{
		TableName:       nodeData.TableName,
		QuotedTableName: nodeData.GetQuotedTableName(),
		Columns:         columns,
		Constraints:     constraints,
	}
}

func (s *dbSchema) findFieldForCol(nodeData *schema.NodeData, col string) *field.Field {
	for _, f := range nodeData.FieldInfo.AllFields() {
		if f.GetDbColName() == col {
			return f
		}
	}
	return nil
}

func (s *dbSchema) processConstraints(nodeData *schema.NodeData, columns []*dbColumn, constraints *[]dbConstraint) error {
	for _, constraint := range nodeData.Constraints {
		switch constraint.Type {
		case input.PrimaryKeyConstraint:
			if err := s.addPrimaryKeyConstraint(nodeData, constraint, columns, constraints); err != nil {
				return err
			}

		case input.UniqueConstraint:
			if err := s.addUniqueConstraint(nodeData, constraint, columns, constraints); err != nil {
				return err
			}

		case input.ForeignKeyConstraint:
			if err := s.addForeignKeyConstraint(nodeData, constraint, columns, constraints); err != nil {
				return err
			}

		case input.CheckConstraint:
			if err := s.addCheckConstraint(nodeData, constraint, constraints); err != nil {
				return err
			}

		default:
			return fmt.Errorf("unsupported constraint type %s", constraint.Type)
		}
	}

	// let's just use exising constraint for this
	for _, index := range nodeData.Indices {
		cols, err := findConstraintDBColumns(index.Columns, columns)
		if err != nil {
			return err
		}

		constraint := &indexConstraint{
			dbColumns:    cols,
			tableName:    nodeData.GetTableName(),
			unique:       index.Unique,
			name:         index.Name,
			indexType:    index.IndexType,
			concurrently: index.Concurrently,
			where:        index.Where,
			ops:          s.getIndexOps(index, cols),
			indexParams:  index.IndexParams,
		}
		if index.IndexType == "" {
			if len(cols) == 1 {
				f := s.findFieldForCol(nodeData, cols[0].DBColName)
				if f != nil {
					constraint.indexType = s.getDefaultIndexType(f)
				}
			}
		}

		if index.FullText != nil {
			fullText := &fullTextConstraint{
				indexConstraint: constraint,
				fullText:        index.FullText,
			}
			*constraints = append(*constraints, fullText)
		} else {
			*constraints = append(*constraints, constraint)
		}
	}
	return nil
}

func (s *dbSchema) addTable(table *dbTable) {
	s.Tables = append(s.Tables, table)
	s.tableMap[table.TableName] = table
}

func (s *dbSchema) processSchema(cfg *codegen.Config) error {
	return s.renderSchema(cfg, cfg.GetRootPathToConfigs())
}

func (s *dbSchema) renderSchema(cfg *codegen.Config, dir string) error {
	if err := s.generateShemaTables(); err != nil {
		return err
	}
	if err := s.checkExtensionLocations(); err != nil {
		return err
	}
	return s.writeSchemaFile(cfg, dir)
}

func (s *dbSchema) generateShemaTables() error {

	addedAtLeastOneEdgeTable := false
	for _, p := range s.schema.Patterns {
		if s.addEdgeTablesFromPattern(p) {
			addedAtLeastOneEdgeTable = true
		}
	}
	for _, info := range s.schema.Nodes {
		nodeData := info.NodeData
		s.addTable(s.getTableForNode(nodeData))

		if s.addEdgeTables(nodeData) {
			addedAtLeastOneEdgeTable = true
		}
	}

	for _, edge := range s.schema.GetGlobalEdges() {
		if s.addEdgeTable(edge) {
			addedAtLeastOneEdgeTable = true
		}
	}

	// make sure to add lookup table enums to the schema
	for _, info := range s.schema.Enums {
		if !info.LookupTableEnum() {
			continue
		}
		// need to use getTableForNode because that adds to map
		table := s.getTableForNode(info.NodeData)
		s.addTable(table)
		// can process enum constraints immediately
		if err := s.processConstraints(info.NodeData, table.Columns, &table.Constraints); err != nil {
			return err
		}
	}

	// process constraints after because easier to access tableMap for fkey constraints
	for _, info := range s.schema.Nodes {
		nodeData := info.NodeData

		table := s.tableMap[nodeData.TableName]

		if err := s.processConstraints(nodeData, table.Columns, &table.Constraints); err != nil {
			return err
		}
	}

	if addedAtLeastOneEdgeTable {
		s.addEdgeConfigTable()
	}

	// sort tables by table name so that we are not always changing the order of the generated schema
	sort.Slice(s.Tables, func(i, j int) bool {
		return s.Tables[i].TableName < s.Tables[j].TableName
	})
	return nil
}

type fileInfo struct {
	exists bool
	// changed time.Time
	contents []byte
}

func checkFileExistsInfo(cfg *codegen.Config, path string) *fileInfo {
	path = filepath.Join(cfg.GetAbsPathToRoot(), path)
	contents, err := os.ReadFile(path)
	if err != nil && os.IsNotExist(err) {
		return &fileInfo{
			exists: false,
		}
	}

	if contents != nil {
		return &fileInfo{
			contents: contents,
			exists:   true,
		}
	}

	return nil
}

func checkVersionsDirectory(cfg *codegen.Config) (int, bool) {
	versionsPath := filepath.Join(cfg.GetAbsPathToRoot(), "src/schema/versions")
	fi, err := os.Stat(versionsPath)
	if err != nil {
		return 0, false
	}
	if !fi.IsDir() {
		return 0, false
	}

	entries, err := os.ReadDir(versionsPath)
	if err != nil {
		return 0, false
	}
	count := 0
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		if strings.HasSuffix(entry.Name(), ".py") {
			count++
		}
	}
	return count, true
}

type dbFileInfo struct {
	schemaPy        *fileInfo
	schemaSql       *fileInfo
	versionsCount   int
	useVersionsInfo bool
}

func checkDBFilesInfo(cfg *codegen.Config) *dbFileInfo {
	schemaPy := checkFileExistsInfo(cfg, "src/schema/schema.py")
	schemaSql := checkFileExistsInfo(cfg, "src/schema/schema.sql")
	versions, versionsDirExists := checkVersionsDirectory(cfg)

	return &dbFileInfo{
		schemaPy:        schemaPy,
		schemaSql:       schemaSql,
		versionsCount:   versions,
		useVersionsInfo: versionsDirExists,
	}
}

const sharedRevisionPrefix = `metadata.info["shared_revisions"] = `

// The generator emits one JSON-compatible assignment. Classification alone
// changes migration replay, not DDL. Keep checking every other byte for drift.
func withoutSharedRevisions(contents string) string {
	before, rest, found := strings.Cut(contents, "\n"+sharedRevisionPrefix)
	if !found {
		return contents
	}
	value, after, ok := strings.Cut(rest, "\n")
	if !ok || !json.Valid([]byte(value)) {
		return contents
	}
	return before + "\n" + after
}

func compareDbFilesInfo(processor *codegen.Processor, before, after *dbFileInfo) error {
	// TODO we need a different way to handle this
	if processor.Config.WriteAllFiles() {
		return nil
	}
	// nothing to do here
	if !before.useVersionsInfo || !after.useVersionsInfo {
		return nil
	}
	// nothing to do here
	if after.versionsCount > before.versionsCount {
		return nil
	}

	// TODO does this account for future formatting differences???

	// time is not enough. we need to check the contents of the files
	// should this be a prompt????
	if after.schemaPy.exists && before.schemaPy.exists &&
		withoutSharedRevisions(string(before.schemaPy.contents)) != withoutSharedRevisions(string(after.schemaPy.contents)) {
		return fmt.Errorf("schema.py changed when no version files changed. there's an ent db error. you should file a bug report about what you were trying to do. it's probably unsupported")
	}

	if after.schemaSql.exists && before.schemaSql.exists && string(before.schemaSql.contents) != string(after.schemaSql.contents) {
		// Allow a one-time refresh from a known older PostgreSQL snapshot
		// format. Keep rejecting same-format drift, unknown versions and downgrades.
		const prefix = "-- ent schema snapshot format: "
		oldSQL, newSQL := string(before.schemaSql.contents), string(after.schemaSql.contents)
		hasFormat := func(sql, version string) bool {
			line, _, ok := strings.Cut(sql, "\n")
			return ok && strings.TrimSuffix(line, "\r") == prefix+version
		}
		legacy := !strings.HasPrefix(oldSQL, prefix)
		if (legacy && hasFormat(newSQL, "1")) ||
			((legacy || hasFormat(oldSQL, "1")) && hasFormat(newSQL, "2")) {
			return nil
		}
		return fmt.Errorf("schema.sql changed when no version files changed. there's an ent db error. you should file a bug report about what you were trying to do. it's probably unsupported")
	}

	return nil
}

func schemaSQLArgs(cfg *codegen.Config, mode string) []string {
	file := cfg.SchemaSQLFilePath()
	if file == "" {
		return nil
	}
	args := []string{mode, "--file", filepath.Join(cfg.GetAbsPathToRoot(), file)}
	if db := cfg.DatabaseToCompareTo(); db != "" {
		args = append(args, "--empty_database", db)
	}
	return args
}

func (s *dbSchema) makeDBChanges(processor *codegen.Processor) error {
	cfg := processor.Config
	err := auto_schema.RunPythonCommand(s.cfg, schemaSQLArgs(cfg, "--run_and_all_sql")...)
	if err != nil {
		return err
	}

	buildInfo := processor.GetBuildInfo()
	// nothing to do here
	// after a downgrade for example, we're forcing write all and no need to check schema.py
	// as it may be out of sync
	if buildInfo != nil && buildInfo.PrevHasForceWriteAll() {
		return nil
	}

	after := checkDBFilesInfo(cfg)

	return compareDbFilesInfo(processor, s.before, after)
}

// Standalone upgrades always use schema.py. During codegen it still describes
// the previous build, so supply the current declaration (including removal).
func UpgradeDB(cfg *codegen.Config, revision string, sql bool, codegenInput *input.Schema) error {
	previous, err := os.ReadFile(filepath.Join(cfg.GetRootPathToConfigs(), "schema.py"))
	if os.IsNotExist(err) {
		return nil // First generation has no migrations to replay.
	}
	if err != nil {
		return err
	}
	extraArgs := []string{fmt.Sprintf("-u=%s", revision)}
	if codegenInput != nil && (codegenInput.SharedRevisions != nil || strings.Contains(string(previous), sharedRevisionPrefix)) {
		data, err := json.Marshal(codegenInput.SharedRevisions)
		if err != nil {
			return err
		}
		extraArgs = append(extraArgs, "--codegen_shared_revisions="+string(data))
	}
	if sql {
		extraArgs = append(extraArgs, "--sql=true")
	}
	return auto_schema.RunPythonCommand(cfg, extraArgs...)
}

func DowngradeDB(cfg *codegen.Config, revision string, keepSchemaFiles bool) error {
	extraArgs := []string{fmt.Sprintf("-d=%s", revision)}
	if keepSchemaFiles {
		extraArgs = append(extraArgs, "--keep_schema_files")
	}
	return auto_schema.RunPythonCommand(cfg, extraArgs...)
}

func SquashN(cfg *codegen.Config, squash int) error {
	extraArgs := []string{fmt.Sprintf("--squash=%d", squash)}
	return auto_schema.RunPythonCommand(cfg, extraArgs...)
}

func SquashAll(cfg *codegen.Config, message string) error {
	extraArgs := []string{"--squash=all", fmt.Sprintf("--message=%s", message)}
	if db := cfg.DatabaseToCompareTo(); db != "" {
		extraArgs = append(extraArgs, "--empty_database", db)
	}
	return auto_schema.RunPythonCommand(cfg, extraArgs...)
}

func FixEdges(cfg *codegen.Config) error {
	return auto_schema.RunPythonCommand(cfg, "-f=True")
}

func RunAlembicCommand(cfg *codegen.Config, command string, args ...string) error {
	if len(args) == 0 {
		return auto_schema.RunPythonCommand(cfg, fmt.Sprintf("--%s", command))
	} else {
		return auto_schema.RunPythonCommand(cfg, fmt.Sprintf("--%s=%s", command, strings.Join(args, ",")))
	}
}

func (s *dbSchema) writeSchemaFile(cfg *codegen.Config, dir string) error {
	data, err := s.getSchemaForTemplate(cfg)
	if err != nil {
		return err
	}
	if err := file.Write(
		&file.TemplatedBasedFileWriter{
			Config:       cfg,
			Data:         data,
			TemplateFS:   templates,
			TemplatePath: "db_schema.tmpl",
			PathToFile:   filepath.Join(dir, "schema.py"),
		},
	); err != nil {
		return err
	}

	return nil
}

func (s *dbSchema) getSchemaForTemplate(cfg codegenapi.Config) (*dbSchemaTemplate, error) {
	ret := &dbSchemaTemplate{
		Config: cfg,
	}

	for _, table := range s.Tables {

		var lines []string
		// columns first
		for _, col := range table.Columns {
			lines = append(lines, col.getLineInTable())
		}
		// then constraints
		for _, constraint := range table.Constraints {
			if err := s.validateConstraintName(table.TableName, constraint); err != nil {
				return nil, err
			}
			lines = append(lines, constraint.getConstraintString())
		}

		ret.Tables = append(ret.Tables, dbSchemaTableInfo{
			TableName:   table.QuotedTableName,
			SchemaLines: lines,
		})
	}

	for _, edge := range s.schema.GetEdges() {
		ret.Edges = append(ret.Edges, dbEdgeInfo{
			EdgeName: edge.EdgeName,
			EdgeLine: s.getEdgeLine(edge),
		})
	}

	addData := func(nodeData *schema.NodeData) error {
		pkeys := []string{}
		for _, field := range nodeData.FieldInfo.AllFields() {
			// we only support single field primary keys here so this is the solution
			// eventually, this needs to change...
			if field.SingleFieldPrimaryKey() {
				pkeys = append(pkeys, strconv.Quote(field.GetDbColName()))
			}
		}

		var rows []string
		for _, row := range nodeData.DBRows {
			var kvPairs []string

			var keys []string
			seenKeys := make(map[string]bool)
			for k := range row {
				if seenKeys[k] {
					continue
				}
				seenKeys[k] = true
				keys = append(keys, k)
			}
			// sort the keys so we can have stable values for testing purposes
			// go through this once in case there's missing keys in some rows
			sort.Strings(keys)

			for _, k := range keys {
				v, ok := row[k]
				if !ok {
					continue
				}

				var val interface{}
				if v == nil {
					val = "None"
				} else {
					// we're assuming a scalar. works for strings, booleans, int, float etc
					b, err := json.Marshal(v)
					val = string(b)
					if err != nil {
						return fmt.Errorf("Error unmarshalling value: %w", err)
					}
				}
				kvPairs = append(kvPairs, fmt.Sprintf("'%s': %v", k, val))
			}
			rows = append(rows, fmt.Sprintf("{%s}", strings.Join(kvPairs, ", ")))
		}

		ret.Data = append(ret.Data, dbDataInfo{
			TableName: nodeData.TableName,
			Rows:      rows,
			Pkeys:     fmt.Sprintf("[%s]", strings.Join(pkeys, ", ")),
		})
		return nil
	}

	// add data values
	for _, info := range s.schema.Enums {
		if info.LookupTableEnum() {
			if err := addData(info.NodeData); err != nil {
				return nil, err
			}
		}
	}

	for _, node := range s.schema.Nodes {
		if !node.NodeData.EnumTable {
			continue
		}

		nodeData := node.NodeData
		if err := addData(nodeData); err != nil {
			return nil, err
		}
	}

	// sort edges
	sort.Slice(ret.Edges, func(i, j int) bool {
		return ret.Edges[i].EdgeName < ret.Edges[j].EdgeName
	})

	// sort data
	sort.Slice(ret.Data, func(i, j int) bool {
		return ret.Data[i].TableName < ret.Data[j].TableName
	})

	if raw := s.schema.GetInputSchema(); raw != nil && raw.SharedRevisions != nil {
		// Only strings, lists and maps. JSON quoting is valid Python for these
		// values and produces deterministic output for the prerequisite maps.
		data, err := json.Marshal(raw.SharedRevisions)
		if err != nil {
			return nil, err
		}
		ret.SharedRevisions = sharedRevisionPrefix + string(data)
	}
	dbExtensions := s.schema.DBExtensions()
	if len(dbExtensions) > 0 {
		extensions := append([]*input.DBExtension{}, dbExtensions...)
		sort.Slice(extensions, func(i, j int) bool {
			return extensions[i].Name < extensions[j].Name
		})
		for _, extension := range extensions {
			ret.DBExtensions = append(ret.DBExtensions, getDBExtensionLine(extension))
		}
	}
	return ret, nil
}

func getPythonBool(val bool) string {
	if val {
		return "True"
	}
	return "False"
}

func getPythonNullableString(val string) string {
	if val == "" {
		return "None"
	}
	return strconv.Quote(val)
}

func getDBExtensionLine(extension *input.DBExtension) string {
	kvPairs := []string{
		getKVPair("name", strconv.Quote(extension.Name)),
		getKVPair("provisioned_by", strconv.Quote(extension.ProvisionedBy)),
		getKVPair("version", getPythonNullableString(extension.Version)),
		getKVPair("install_schema", getPythonNullableString(extension.InstallSchema)),
		getKVPair("drop_cascade", getPythonBool(extension.DropCascade)),
	}
	return getKVDict(kvPairs)
}

func (s *dbSchema) getEdgeLine(edge *ent.AssocEdgeData) string {
	kvPairs := []string{
		getKVPair("edge_name", strconv.Quote(edge.EdgeName)),
		getKVPair("edge_type", strconv.Quote(string(edge.EdgeType))),
		getKVPair("edge_table", strconv.Quote(edge.EdgeTable)),
		getKVPair("symmetric_edge", s.getSymmetricEdgeValInEdge(edge)),
		getKVPair("inverse_edge_type", s.getInverseEdgeValInEdge(edge)),
	}

	return getKVDict(kvPairs)
}

func getKVDict(kvPairs []string) string {
	return fmt.Sprintf("{%s}", strings.Join(kvPairs, ", "))
}

func getKVPair(key, val string) string {
	return strconv.Quote(key) + ":" + val
}

func formatPythonValue(value interface{}) string {
	switch v := value.(type) {
	case string:
		return strconv.Quote(v)
	case bool:
		if v {
			return "True"
		}
		return "False"
	default:
		rv := reflect.ValueOf(value)
		switch rv.Kind() {
		case reflect.Float32:
			f := rv.Float()
			if f == float64(int64(f)) {
				return strconv.FormatInt(int64(f), 10)
			}
			return strconv.FormatFloat(f, 'f', -1, 32)
		case reflect.Float64:
			f := rv.Float()
			if f == float64(int64(f)) {
				return strconv.FormatInt(int64(f), 10)
			}
			return strconv.FormatFloat(f, 'f', -1, 64)
		case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
			return strconv.FormatInt(rv.Int(), 10)
		case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
			return strconv.FormatUint(rv.Uint(), 10)
		default:
			panic(fmt.Sprintf("unsupported python value type %T", value))
		}
	}
}

func getStringMapDict(m map[string]string) string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	sort.Strings(keys)

	kvPairs := make([]string, 0, len(keys))
	for _, key := range keys {
		kvPairs = append(kvPairs, getKVPair(key, strconv.Quote(m[key])))
	}
	return getKVDict(kvPairs)
}

func getInterfaceMapDict(m map[string]interface{}) string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	sort.Strings(keys)

	kvPairs := make([]string, 0, len(keys))
	for _, key := range keys {
		kvPairs = append(kvPairs, getKVPair(key, formatPythonValue(m[key])))
	}
	return getKVDict(kvPairs)
}

func (s *dbSchema) getIndexOps(index *input.Index, cols []*dbColumn) map[string]string {
	columnNames, ops := index.Columns, index.Ops
	if len(ops) == 0 {
		return nil
	}

	colMap := make(map[string]string)
	for i, col := range cols {
		colMap[col.DBColName] = col.DBColName
		if i < len(columnNames) {
			colMap[columnNames[i]] = col.DBColName
		}
	}

	ret := make(map[string]string)
	for key, value := range ops {
		if ref := s.schema.OperatorClass(index, key); ref != nil {
			value = s.useExtension(ref)
		}
		if col, ok := colMap[key]; ok {
			ret[col] = value
		} else {
			ret[key] = value
		}
	}

	return ret
}

func (s *dbSchema) getSymmetricEdgeValInEdge(edge *ent.AssocEdgeData) string {
	if edge.SymmetricEdge {
		return "True"
	}
	return "False"
}

func (s *dbSchema) getInverseEdgeValInEdge(edge *ent.AssocEdgeData) string {
	if !edge.InverseEdgeType.Valid {
		return "None"
	}
	return strconv.Quote(edge.InverseEdgeType.String)
}

func (s *dbSchema) addEdgeConfigTable() {
	tableName := "assoc_edge_config"
	var columns []*dbColumn
	var constraints []dbConstraint

	// actually, this may make sense as a manual EntConfig and node...

	edgeTypeCol := s.getEdgeTypeColumn()
	columns = append(columns, edgeTypeCol)
	edgeNameCol := s.getEdgeNameColumn()
	columns = append(columns, edgeNameCol)
	columns = append(columns, s.getSymmetricEdgeColumn())
	inverseEdgeTypeCol := s.getInverseEdgeTypeColumn()
	columns = append(columns, inverseEdgeTypeCol)
	columns = append(columns, s.getEdgeTableColumn())

	// // why not?
	columns = append(columns, s.getCreatedAtColumn())
	columns = append(columns, s.getUpdatedAtColumn())

	// primary key constraint on the edge_type col
	constraints = append(constraints, &primaryKeyConstraint{
		dbColumns: []*dbColumn{edgeTypeCol},
		tableName: tableName,
		name:      "assoc_edge_config_edge_type_pkey",
	})
	// TODO make edgeName column unique
	constraints = append(constraints, &uniqueConstraint{
		dbColumns: []*dbColumn{edgeNameCol},
		tableName: tableName,
	})
	// foreign key constraint on the edge_type column on the same table
	constraints = append(constraints, &foreignKeyConstraint{
		tableName:     tableName,
		columns:       []*dbColumn{inverseEdgeTypeCol},
		fkeyTableName: tableName,
		fkeyColumns:   []*dbColumn{edgeTypeCol},
		onDelete:      "RESTRICT",
		name:          "assoc_edge_config_inverse_edge_type_fkey",
	})

	s.addTable(&dbTable{
		TableName:       tableName,
		QuotedTableName: strconv.Quote(tableName),
		Columns:         columns,
		Constraints:     constraints,
	})
}

func (s *dbSchema) addEdgeTables(nodeData *schema.NodeData) bool {
	hasTable := false
	for _, assocEdge := range nodeData.EdgeInfo.Associations {
		if s.addEdgeTable(assocEdge) {
			hasTable = true
		}
	}
	return hasTable
}

func (s *dbSchema) addEdgeTablesFromPattern(p *schema.PatternInfo) bool {
	hasTable := false
	for _, assocEdge := range p.AssocEdges {
		if s.addEdgeTable(assocEdge) {
			hasTable = true
		}
	}
	return hasTable
}

func (s *dbSchema) addEdgeTable(assocEdge *edge.AssociationEdge) bool {
	// TODO add test for this. if we have an inverse edge, no need to create
	// a table for it since it's stored in the same table as original edge and that'll
	// handle creating table
	if !assocEdge.CreateEdge() {
		return false
	}
	// edge with shared table. nothing to do here
	if s.tableMap[assocEdge.TableName] != nil {
		return false
	}
	table := s.createEdgeTable(assocEdge)
	s.addTable(table)
	return true
}

func (s *dbSchema) createEdgeTable(assocEdge *edge.AssociationEdge) *dbTable {
	tableName := assocEdge.TableName

	var columns []*dbColumn
	id1Col := s.getID1Column()
	columns = append(columns, id1Col)
	columns = append(columns, s.getID1TypeColumn())
	edgeTypeCol := s.getEdgeTypeColumn()
	columns = append(columns, edgeTypeCol)
	id2Col := s.getID2Column()
	columns = append(columns, id2Col)
	columns = append(columns, s.getID2TypeColumn())
	timeCol := s.getTimeColumn()
	columns = append(columns, timeCol)
	columns = append(columns, s.getDataColumn())

	pkeyName := ""
	if !s.schema.EdgeTableExists(tableName) {
		pkeyName = base.GetPrimaryKeyName(tableName)
	}
	constraints := []dbConstraint{
		&primaryKeyConstraint{
			dbColumns: []*dbColumn{id1Col, edgeTypeCol, id2Col},
			tableName: tableName,
			name:      pkeyName,
		},
		&indexConstraint{
			dbColumns: []*dbColumn{timeCol},
			tableName: tableName,
		},
	}

	for _, f := range s.schema.ExtraEdgeFields() {
		columns = append(columns, s.getColumnInfoForFieldWithTable(f, tableName, &constraints))
	}

	s.addEdgeIndices(tableName, columns, &constraints)

	// add unique constraint for edge
	// TODO this only works when it's one table per edge
	// we need to add logic to deal with this
	if assocEdge.Unique {
		constraints = append(constraints, &uniqueConstraint{
			dbColumns: []*dbColumn{
				id1Col,
				edgeTypeCol,
			},
			tableName: tableName,
		})
	}

	return &dbTable{
		TableName:       tableName,
		QuotedTableName: strconv.Quote(tableName),
		Columns:         columns,
		Constraints:     constraints,
	}
}

func (s *dbSchema) addEdgeIndices(tableName string, columns []*dbColumn, constraints *[]dbConstraint) {
	edgeIndices := s.schema.EdgeIndices()
	if len(edgeIndices) == 0 {
		return
	}

	for _, index := range edgeIndices {
		cols, err := findConstraintDBColumns(index.Columns, columns)
		if err != nil {
			panic(err)
		}
		name := index.Name
		if name != "" {
			name = names.ToDBColumn(tableName, name)
		}

		constraint := &indexConstraint{
			dbColumns:    cols,
			tableName:    tableName,
			unique:       index.Unique,
			name:         name,
			indexType:    index.IndexType,
			concurrently: index.Concurrently,
			where:        index.Where,
			ops:          s.getIndexOps(index, cols),
			indexParams:  index.IndexParams,
		}
		if index.FullText != nil {
			panic("full text indexes not supported for edge tables")
		}
		*constraints = append(*constraints, constraint)
	}
}

func (s *dbSchema) getColumnInfoForField(f *field.Field, nodeData *schema.NodeData, constraints *[]dbConstraint) *dbColumn {
	return s.getColumnInfoForFieldWithTable(f, nodeData.GetTableName(), constraints)
}

func (s *dbSchema) getColumnInfoForFieldWithTable(f *field.Field, tableName string, constraints *[]dbConstraint) *dbColumn {
	dbType := f.GetDbTypeForField()
	if ref := s.schema.ExtensionType(f); ref != nil {
		qualified := s.useExtension(ref)
		dbType = fmt.Sprintf("auto_schema.schema_item.CustomSQLAlchemyType(%s)", strconv.Quote(qualified))
	}
	var extraParts []string
	if f.Nullable() {
		extraParts = append(extraParts, "nullable=True")
	} else {
		extraParts = append(extraParts, "nullable=False")
	}
	val := f.DefaultValue()
	if val != nil {
		extraParts = append(extraParts, fmt.Sprintf("server_default='%s'", *val))
	}
	col := s.getColumn(f.FieldName, f.GetDbColName(), dbType, extraParts)

	// index is still on a per field type so we leave this here
	s.addIndexConstraint(f, tableName, col, constraints)

	return col
}

func (s *dbSchema) getGeneratedColumnFromIndex(nodeData *schema.NodeData, index *input.Index, colMap map[string]*dbColumn) *dbColumn {
	if index.FullText == nil || index.FullText.GeneratedColumnName == "" {
		return nil
	}

	// convert to db col names
	cols := make([]string, len(index.Columns))
	for i, v := range index.Columns {
		cols[i] = colMap[v].DBColName
	}

	weights := &input.FullTextWeight{}
	if index.FullText.Weights != nil {
		convertWeights := func(input []string) []string {
			output := make([]string, len(input))
			for i, v := range input {
				output[i] = colMap[v].DBColName
			}
			return output
		}
		weights.A = convertWeights(index.FullText.Weights.A)
		weights.B = convertWeights(index.FullText.Weights.B)
		weights.C = convertWeights(index.FullText.Weights.C)
		weights.D = convertWeights(index.FullText.Weights.D)
	}

	postgresql_using_internals := getPostgresUsingInternals(index.FullText, cols, weights)

	col := &dbColumn{
		DBColName: index.FullText.GeneratedColumnName,
		DBType:    "postgresql.TSVECTOR",
		extraParts: []string{
			fmt.Sprintf("sa.Computed(%s)",
				strconv.Quote(postgresql_using_internals),
			),
		},
	}

	return col
}

func findColumn(columns []*dbColumn, name string) *dbColumn {
	for _, col := range columns {
		if col.DBColName == name || col.EntFieldName == name {
			return col
		}
	}
	return nil
}

func findConstraintDBColumns(constraintCols []string, columns []*dbColumn) ([]*dbColumn, error) {
	var dbColumns []*dbColumn

	for _, col := range constraintCols {
		dbColumn := findColumn(columns, col)
		if dbColumn == nil {
			return nil, fmt.Errorf("couldn't find column with name %s", col)
		}
		dbColumns = append(dbColumns, dbColumn)
	}
	return dbColumns, nil
}

func (s *dbSchema) addPrimaryKeyConstraint(nodeData *schema.NodeData, inputConstraint *input.Constraint, columns []*dbColumn, constraints *[]dbConstraint) error {
	dbColumns, err := findConstraintDBColumns(inputConstraint.Columns, columns)

	if err != nil {
		return err
	}

	constraint := &primaryKeyConstraint{
		name:      inputConstraint.Name,
		dbColumns: dbColumns,
		tableName: nodeData.GetTableName(),
	}
	*constraints = append(*constraints, constraint)
	return nil
}

// adds a foreignKeyConstraint to the array of constraints
// also returns new dbType of column
func (s *dbSchema) addForeignKeyConstraint(nodeData *schema.NodeData, inputConstraint *input.Constraint, columns []*dbColumn, constraints *[]dbConstraint) error {

	fkeyTableName := inputConstraint.ForeignKey.TableName
	fkeyTable := s.tableMap[fkeyTableName]
	if fkeyTable == nil {
		return fmt.Errorf("couldn't find table %s", fkeyTableName)
	}

	dbColumns, err := findConstraintDBColumns(inputConstraint.Columns, columns)
	if err != nil {
		return err
	}

	var fkeyColumns []*dbColumn

	for idx, colName := range inputConstraint.ForeignKey.Columns {
		fkeyCol := findColumn(fkeyTable.Columns, colName)
		if fkeyCol == nil {
			return fmt.Errorf("couldn't find foreign column with name %s", colName)
		}

		// if the foreign key is a uuid and we have it as string, convert the type we
		// store in the db from string to UUID. This only works the first time the table
		// is defined.
		// Need to handle uuid as a first class type in Config files and/or handle the conversion from string to uuid after the fact
		if fkeyCol.DBType == "postgresql.UUID()" {
			col := dbColumns[idx]
			if col.DBType == "sa.Text()" {
				col.DBType = "postgresql.UUID()"
			}
		}
		fkeyColumns = append(fkeyColumns, fkeyCol)
	}

	constraint := &foreignKeyConstraint{
		tableName:     nodeData.GetTableName(),
		columns:       dbColumns,
		fkeyTableName: fkeyTable.TableName,
		fkeyColumns:   fkeyColumns,
		name:          inputConstraint.Name,
		onDelete:      string(inputConstraint.ForeignKey.OnDelete),
	}
	*constraints = append(*constraints, constraint)
	return nil
}

func (s *dbSchema) addUniqueConstraint(nodeData *schema.NodeData, inputConstraint *input.Constraint, columns []*dbColumn, constraints *[]dbConstraint) error {
	dbColumns, err := findConstraintDBColumns(inputConstraint.Columns, columns)

	if err != nil {
		return err
	}
	constraint := &uniqueConstraint{
		dbColumns: dbColumns,
		tableName: nodeData.GetTableName(),
		name:      inputConstraint.Name,
	}
	*constraints = append(*constraints, constraint)
	return nil
}

func (s *dbSchema) getDefaultIndexType(f *field.Field) input.IndexType {
	// default index type for lists|jsonb when not specified is gin type
	typ := f.GetFieldType()
	if enttype.IsListType(typ) || enttype.IsJSONBType(typ) {
		return input.Gin
	}

	return ""
}

func (s *dbSchema) addIndexConstraint(f *field.Field, tableName string, col *dbColumn, constraints *[]dbConstraint) {
	if !f.Index() {
		return
	}
	constraint := &indexConstraint{
		dbColumns:    []*dbColumn{col},
		tableName:    tableName,
		concurrently: f.IndexConcurrently(),
		where:        f.IndexWhere(),
	}
	// default index type for lists when not specified is gin type
	idxType := s.getDefaultIndexType(f)
	if idxType != "" {
		constraint.indexType = input.Gin
	}
	*constraints = append(*constraints, constraint)
}

func (s *dbSchema) addCheckConstraint(nodeData *schema.NodeData, inputConstraint *input.Constraint, constraints *[]dbConstraint) error {
	if len(inputConstraint.Columns) != 0 {
		return fmt.Errorf("constraint with columns not supported")
	}
	constraint := &checkConstraint{
		name:      inputConstraint.Name,
		condition: inputConstraint.Condition,
	}
	*constraints = append(*constraints, constraint)
	return nil
}

// TODO: eventually create EntConfigs/EntPatterns for these and take it from that instead of this manual behavior.
// There's too many of this...

// TODO remove these. only exists for assoc_edge_config column until we change this
// getCreatedAtColumn returns the dbColumn for every created_at column in a node table.
func (s *dbSchema) getCreatedAtColumn() *dbColumn {
	return s.getColumn(
		"CreatedAt",
		"created_at",
		"sa.TIMESTAMP()",
		[]string{
			"nullable=False",
		},
	)
}

// getUpdatedAtColumn returns the dbColumn for every updated_at column in a node table.
func (s *dbSchema) getUpdatedAtColumn() *dbColumn {
	return s.getColumn(
		"UpdatedAt",
		"updated_at",
		"sa.TIMESTAMP()",
		[]string{
			"nullable=False",
		},
	)
}

func (s *dbSchema) getIDColumn() string {
	if config.IsSQLiteDialect() {
		return "sa.Text()"
	}
	return "postgresql.UUID()"
}

// getID1Column returns the id1 column for the first id in an edge table.
func (s *dbSchema) getID1Column() *dbColumn {
	return s.getColumn(
		"ID1",
		"id1",
		s.getIDColumn(),
		[]string{
			"nullable=False",
		},
	)
}

// getID1TypeColumn returns the id1_type column for the type of the first id in an edge table.
func (s *dbSchema) getID1TypeColumn() *dbColumn {
	return s.getColumn(
		"ID1Type",
		"id1_type",
		"sa.Text()",
		[]string{
			"nullable=False",
		},
	)
}

// getEdgeType returns the id1 column for the first id in an edge table.
func (s *dbSchema) getEdgeTypeColumn() *dbColumn {
	return s.getColumn(
		"EdgeType",
		"edge_type",
		s.getIDColumn(),
		[]string{
			"nullable=False",
		},
	)
}

// getID2Column returns the id2 column for the second id in an edge table.
func (s *dbSchema) getID2Column() *dbColumn {
	return s.getColumn(
		"ID2",
		"id2",
		s.getIDColumn(),
		[]string{
			"nullable=False",
		},
	)
}

// getID2TypeColumn returns the id2_type column for the type of the second id in an edge table.
func (s *dbSchema) getID2TypeColumn() *dbColumn {
	return s.getColumn(
		"ID2Type",
		"id2_type",
		"sa.Text()",
		[]string{
			"nullable=False",
		},
	)
}

// getTimeColumn returns the time column for the time the row was inserted in an edge table
func (s *dbSchema) getTimeColumn() *dbColumn {
	return s.getColumn(
		"Time",
		"time",
		"sa.TIMESTAMP()",
		[]string{
			"nullable=False",
		},
	)
}

// getData returns the data column for any arbitrary data that can be stored in an edge table
func (s *dbSchema) getDataColumn() *dbColumn {
	return s.getColumn(
		"Data",
		"data",
		"sa.Text()",
		[]string{
			"nullable=True",
		},
	)
}

func (s *dbSchema) getSymmetricEdgeColumn() *dbColumn {
	// TODO handle reserved keywords automatically.
	// this was originally symmetric which isn't allowed
	// see https://www.postgresql.org/docs/8.1/sql-keywords-appendix.html
	return s.getColumn(
		"SymmetricEdge",
		"symmetric_edge",
		"sa.Boolean()",
		[]string{
			"nullable=False",
			"server_default='false'",
		},
	)
}

func (schema *dbSchema) getEdgeNameColumn() *dbColumn {
	return schema.getColumn(
		"EdgeName",
		"edge_name",
		"sa.Text()",
		[]string{
			"nullable=False",
		},
	)
}

func (s *dbSchema) getInverseEdgeTypeColumn() *dbColumn {
	return s.getColumn(
		"InverseEdgeType",
		"inverse_edge_type",
		s.getIDColumn(),
		[]string{
			"nullable=True",
		},
	)
}

func (s *dbSchema) getEdgeTableColumn() *dbColumn {
	return s.getColumn(
		"EdgeTable",
		"edge_table",
		"sa.Text()",
		[]string{
			"nullable=False",
		},
	)
}

func (s *dbSchema) getColumn(fieldName, dbName, dbType string, extraParts []string) *dbColumn {
	return &dbColumn{EntFieldName: fieldName, DBColName: dbName, DBType: dbType, extraParts: extraParts}
}

// represents information needed by the schema template file to generate the schema for a table
type dbSchemaTableInfo struct {
	TableName   string
	SchemaLines []string // list of lines that will be generated for each table e.g. sa.Column(...), sa.PrimaryKeyConstraint(...) etc
}

type dbEdgeInfo struct {
	EdgeName string
	EdgeLine string // generated line for edge (python dict)
}

type dbDataInfo struct {
	TableName string
	Pkeys     string
	Rows      []string
}

// wrapper object to represent the list of tables that will be passed to a schema template file
type dbSchemaTemplate struct {
	Config          codegenapi.Config
	Tables          []dbSchemaTableInfo
	Edges           []dbEdgeInfo
	Data            []dbDataInfo
	DBExtensions    []string
	SharedRevisions string
}
