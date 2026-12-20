package db

import (
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/field"
	"github.com/lolopinto/ent/internal/schema/change"
	"github.com/stretchr/testify/require"
)

func TestIncrementalExtensionTypeQualification(t *testing.T) {
	info := func(py, sql string) *dbFileInfo {
		return &dbFileInfo{
			schemaPy:      &fileInfo{exists: true, contents: []byte(py)},
			schemaSql:     &fileInfo{exists: true, contents: []byte(sql)},
			versionsCount: 1, useVersionsInfo: true,
		}
	}
	before := info(`    sa.Column("embedding", auto_schema.schema_item.CustomSQLAlchemyType("vector(6)"), nullable=True),`, `    embedding vector(6),`)
	after := info(`    sa.Column("embedding", auto_schema.schema_item.CustomSQLAlchemyType("\"extensions\".vector(6)"), nullable=True),`, `    embedding "extensions".vector(6),`)
	processor := &codegen.Processor{Config: &codegen.Config{}}
	require.ErrorContains(t, compareDbFilesInfo(processor, before, after), "schema.py changed")
	processor.ChangeMap = change.ChangeMap{"Chunk": {{
		Change: change.ModifyField,
		ExtraInfo: field.ExtensionTypeQualification{
			Column: "embedding", Before: "vector(6)", After: `"extensions".vector(6)`,
		},
	}}}
	require.NoError(t, compareDbFilesInfo(processor, before, after))
	sql := after.schemaSql.contents
	after.schemaSql.contents = []byte(`    embedding "extensions".vector(6) NOT NULL,`)
	require.ErrorContains(t, compareDbFilesInfo(processor, before, after), "schema.sql changed")
	after.schemaSql.contents = append(sql, "\nSELECT 1;"...)
	require.ErrorContains(t, compareDbFilesInfo(processor, before, after), "schema.sql changed")
	after.schemaPy.contents = append(after.schemaPy.contents, "\nunrelated"...)
	require.ErrorContains(t, compareDbFilesInfo(processor, before, after), "schema.py changed")
}

func TestIncrementalSnapshotFormatTransition(t *testing.T) {
	const header = "-- ent schema snapshot format: 1\n"
	const legacy = "CREATE EXTENSION IF NOT EXISTS hstore;\n"
	const v1 = header + "CREATE EXTENSION IF NOT EXISTS hstore VERSION '1.8';\n"
	const v1CRLF = "-- ent schema snapshot format: 1\r\n" + legacy
	const v2CRLF = "-- ent schema snapshot format: 2\r\n" + legacy
	const current = "-- ent schema snapshot format: 2\nDO $ent$ BEGIN END $ent$;\n"
	for _, tc := range []struct {
		name          string
		before, after string
		changeSchema  bool
		wantError     string
	}{
		{name: "refresh legacy format without a migration", before: legacy, after: current},
		{name: "older generator can still refresh legacy SQL", before: legacy, after: v1},
		{name: "refresh pinned extensions without a migration", before: v1, after: current},
		{name: "refresh CRLF v1 to LF v2", before: v1CRLF, after: current},
		{name: "refresh LF v1 to CRLF v2", before: v1, after: v2CRLF},
		{name: "CRLF v2 still detects drift", before: v2CRLF, after: v2CRLF + "SELECT 1;\r\n", wantError: "schema.sql changed"},
		{name: "unknown CRLF format", before: "-- ent schema snapshot format: 10\r\n" + legacy, after: current, wantError: "schema.sql changed"},
		{name: "v1 still detects drift", before: v1, after: v1 + "SELECT 1;\n", wantError: "schema.sql changed"},
		{name: "refresh cannot hide schema changes", before: v1, after: current, changeSchema: true, wantError: "schema.py changed"},
		{name: "unchanged current format", before: current, after: current},
		{name: "current format still detects drift", before: current, after: current + "SELECT 1;\n", wantError: "schema.sql changed"},
		{name: "legacy format still detects drift", before: legacy, after: legacy + "SELECT 1;\n", wantError: "schema.sql changed"},
		{name: "format refresh cannot hide schema changes", before: legacy, after: current, changeSchema: true, wantError: "schema.py changed"},
		{name: "unknown format is not a refresh", before: legacy, after: "-- ent schema snapshot format: 3\n" + legacy, wantError: "schema.sql changed"},
		{name: "format downgrade is not a refresh", before: current, after: v1, wantError: "schema.sql changed"},
		{name: "removing the marker is not a refresh", before: current, after: legacy, wantError: "schema.sql changed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			info := func(sql, schema string) *dbFileInfo {
				return &dbFileInfo{
					schemaPy:        &fileInfo{exists: true, contents: []byte(schema)},
					schemaSql:       &fileInfo{exists: true, contents: []byte(sql)},
					versionsCount:   1,
					useVersionsInfo: true,
				}
			}
			before := info(tc.before, "metadata")
			after := info(tc.after, "metadata")
			if tc.changeSchema {
				after.schemaPy.contents = []byte("changed metadata")
			}
			processor := &codegen.Processor{Config: &codegen.Config{}}
			err := compareDbFilesInfo(processor, before, after)
			if tc.wantError == "" {
				require.NoError(t, err)
			} else {
				require.ErrorContains(t, err, tc.wantError)
			}
		})
	}
}
