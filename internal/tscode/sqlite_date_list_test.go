package tscode

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/lolopinto/ent/ent"
	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/require"
)

func TestSQLiteDateListRoundTrip(t *testing.T) {
	useSQLiteForCodegen(t)
	root := t.TempDir()
	dates := func(name string, kind input.DBType, nullable, nullableContents bool) *input.Field {
		return &input.Field{Name: name, Nullable: nullable, Type: &input.FieldType{
			DBType: input.List, ListElemType: &input.FieldType{DBType: kind}, NullableContents: nullableContents,
		}}
	}
	s, err := schema.ParseFromInputSchema(&codegenapi.DummyConfig{}, &input.Schema{
		Nodes: map[string]*input.Node{"Calendar": {
			Fields: []*input.Field{
				{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
				// An enum named List generates a local convertList function.
				{Name: "list", Type: &input.FieldType{DBType: input.StringEnum, Type: "List", GraphQLType: "List", Values: []string{"INBOX", "DONE"}}},
				dates("holidays", input.Date, false, false),
				dates("optionalHolidays", input.Date, true, false),
				dates("datesWithGaps", input.Date, false, true),
				dates("events", input.Timestamp, true, true),
			},
			Actions: []*input.Action{{Operation: ent.CreateAction}},
		}},
	}, base.TypeScript)
	require.NoError(t, err)
	dir := filepath.Join(root, "src/schema")
	processor, err := codegen.NewTestCodegenProcessor(dir, s, &codegen.CodegenConfig{})
	require.NoError(t, err)
	require.NoError(t, processor.Run([]codegen.Step{new(Step)}, "", codegen.DisablePrompts(), codegen.DisableFormat(), codegen.FromTest()))
	require.NoError(t, os.MkdirAll(dir, 0755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "calendar.ts"), []byte(`
		import {UUIDType, DateListType, TimestampListType, EnumType} from "@snowtop/ent/schema";
		export default { fields: {
			id: UUIDType(),
			list: EnumType({tsType:"List", values:["INBOX", "DONE"]}),
			holidays: DateListType(),
			optionalHolidays: DateListType({nullable: true}),
			datesWithGaps: DateListType({nullableContents: true}),
			events: TimestampListType({nullable: true, nullableContents: true}),
		}};
	`), 0644))
	cmd := exec.Command("node", "-r", "ts-node/register/transpile-only", "-e", `
		const assert = require("node:assert/strict");
		const {randomUUID} = require("node:crypto");
		const {test, after} = require("node:test");
		require("tsconfig-paths").register({baseUrl: process.cwd(), paths: {
			"@snowtop/ent": ["src/index.ts"], "@snowtop/ent/*": ["src/*"], "src/*": [process.argv[1]+"/src/*"],
		}});
		const {DB, IDViewer} = require("@snowtop/ent");
		delete process.env.DB_CONNECTION_STRING;
		DB.initDB({connectionString: "sqlite:///"});
		after(() => DB.getInstance().endPool());
		const {Calendar} = require("src/ent/internal");
		const CreateCalendarAction = require("src/ent/calendar/actions/create_calendar_action").default;
		const db = DB.getInstance().getSQLiteClient();
		db.execSync("CREATE TABLE calendars (id TEXT PRIMARY KEY, list TEXT, holidays TEXT NOT NULL, optional_holidays TEXT, dates_with_gaps TEXT NOT NULL, events TEXT)");
		const day = "2026-12-24";
		test("load a previously stored SQLite date list", async () => {
			const id = randomUUID();
			db.execSync("INSERT INTO calendars VALUES (?, 'INBOX', ?, ?, ?, NULL)", [id, JSON.stringify([day]), "[]", "[null]"]);
			const calendar = await Calendar.loadX(new IDViewer(id), id);
			assert.deepEqual(calendar.holidays, [day]);
			assert.deepEqual(calendar.optionalHolidays, []);
			assert.deepEqual(calendar.datesWithGaps, [null]);
		});
		for (const [holidays, optionalHolidays] of [[[day], [day]], [[], []], [[day], null]]) {
			test("save and reload " + JSON.stringify({holidays, optionalHolidays}), async () => {
				const id = randomUUID();
				const datesWithGaps = [day, null];
				const events = [new Date("2026-12-24T08:30:00Z"), null];
				const action = CreateCalendarAction.create(new IDViewer(id), {
					id, list: "INBOX", holidays, optionalHolidays, datesWithGaps, events,
				});
				function check(calendar) {
					assert.deepEqual(calendar.holidays, holidays);
					assert.deepEqual(calendar.optionalHolidays, optionalHolidays);
					assert.deepEqual(calendar.datesWithGaps, datesWithGaps);
					assert.deepEqual(calendar.events, events);
				}
				check(await action.builder.orchestrator.getPossibleUnsafeEntForPrivacy());
				check(await action.saveX());
				check(await Calendar.loadX(new IDViewer(id), id));
			});
		}
	`, root)
	cmd.Dir = "../../ts"
	out, err := cmd.CombinedOutput()
	require.NoError(t, err, "%s", out)
}
