package schema_test

import (
	"testing"

	entconfig "github.com/lolopinto/ent/ent/config"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func withPostgresDialect(t *testing.T) {
	t.Helper()

	prev := *entconfig.Get().DB
	entconfig.ResetConfig(&entconfig.DBConfig{Dialect: "postgres"})
	t.Cleanup(func() {
		entconfig.ResetConfig(&prev)
	})
}

func TestGlobalEdge(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			GlobalEdges: []*input.AssocEdge{
				{
					Name:       "external_info",
					SchemaName: "User",
				},
				{
					Name:       "external_info_on_wheels",
					SchemaName: "User",
				},
			},
		},
	}
	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.Nil(t, err)
	assert.Len(t, schema.Nodes, 1)

	edges := schema.GetGlobalEdges()
	require.Len(t, edges, 2)

	consts := schema.GetGlobalConsts()
	groups := consts.GetConstantGroups()
	require.Len(t, groups, 1)

	edgeConsts := groups["ent.EdgeType"]
	require.Len(t, edgeConsts.Constants, 2)

	require.NotNil(t, edgeConsts.Constants["GlobalToExternalInfoOnWheelsEdge"])
	require.NotNil(t, edgeConsts.Constants["GlobalToExternalInfoEdge"])
}

func TestGlobalEdgeWithInverse(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			GlobalEdges: []*input.AssocEdge{
				{
					Name:       "external_info",
					SchemaName: "User",
					InverseEdge: &input.InverseAssocEdge{
						Name: "user_external_info",
					},
				},
			},
		},
	}

	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.Nil(t, err)
	assert.Len(t, schema.Nodes, 1)

	edges := schema.GetGlobalEdges()
	require.Len(t, edges, 1)

	consts := schema.GetGlobalConsts()
	groups := consts.GetConstantGroups()
	require.Len(t, groups, 1)

	edgeConsts := groups["ent.EdgeType"]
	require.Len(t, edgeConsts.Constants, 1)

	require.NotNil(t, edgeConsts.Constants["GlobalToExternalInfoEdge"])

	user := schema.Nodes["User"]
	userGroups := user.NodeData.GetConstantGroups()
	require.Len(t, userGroups, 2)

	useEdgeConsts := userGroups["ent.EdgeType"]
	require.Len(t, useEdgeConsts.Constants, 1)

	require.NotNil(t, useEdgeConsts.Constants["UserToUserExternalInfoEdge"])
}

func TestExtraEdgeCols(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
				},
				AssocEdges: []*input.AssocEdge{
					{
						Name:       "friends",
						SchemaName: "User",
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			ExtraEdgeFields: []*input.Field{
				{
					Name: "deleted_at",
					Type: &input.FieldType{
						DBType: input.Timestamp,
					},
				},
			},
			EdgeIndices: []*input.Index{
				{
					Columns: []string{"id1", "edge_type", "deleted_at"},
				},
			},
			GlobalEdges: []*input.AssocEdge{
				{
					Name:       "external_info",
					SchemaName: "User",
					InverseEdge: &input.InverseAssocEdge{
						Name: "user_external_info",
					},
				},
			},
		},
	}

	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.Nil(t, err)
	assert.Len(t, schema.Nodes, 1)

	extraFields := schema.ExtraEdgeFields()
	require.Len(t, extraFields, 1)
	require.Equal(t, extraFields[0].FieldName, "deleted_at")

	edgeIndices := schema.EdgeIndices()
	require.Len(t, edgeIndices, 1)
	require.Equal(t, []string{"id1", "edge_type", "deleted_at"}, edgeIndices[0].Columns)
}

func TestFieldRequiresDeclaredDBExtension(t *testing.T) {
	withPostgresDialect(t)

	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"Location": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "point",
						Type: &input.FieldType{
							DBType:       input.String,
							Type:         "Point",
							GraphQLType:  "Point",
							PostgresType: "point",
							DBExtension:  "postgis",
						},
					},
				},
			},
		},
	}

	_, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.EqualError(t, err, "field point on Location requires db extension postgis to be declared in ent.config.ts")
}

func TestFieldWithDeclaredDBExtension(t *testing.T) {
	withPostgresDialect(t)

	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"Location": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "point",
						Type: &input.FieldType{
							DBType:       input.String,
							Type:         "Point",
							GraphQLType:  "Point",
							PostgresType: "point",
							DBExtension:  "postgis",
						},
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			DBExtensions: []*input.DBExtension{
				{
					Name: "postgis",
				},
			},
		},
	}

	_, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.ErrorContains(t, err, "requires installSchema")
	inputSchema.GlobalSchema.DBExtensions[0].InstallSchema = "public"
	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.NoError(t, err)

	location := schema.Nodes["Location"]
	require.NotNil(t, location)
	field := location.NodeData.FieldInfo.GetFieldByName("point")
	require.NotNil(t, field)
	assert.Equal(t, `auto_schema.schema_item.CustomSQLAlchemyType("point")`, field.GetDbTypeForField())
	assert.Equal(t, "postgis", field.GetDBExtension())
	assert.Empty(t, schema.LoaderExtensions(location.NodeData))
	key := inputSchema.Nodes["Location"].Fields[1]
	key.Unique = true
	key.StorageKey = "point_key"
	schema, err = parseFromInputSchema(inputSchema, base.TypeScript)
	require.NoError(t, err)
	assert.Equal(t, map[string]string{"point_key": "postgis"}, schema.LoaderExtensions(schema.Nodes["Location"].NodeData))
	key.Type.PostgresType = "point[]"
	schema, err = parseFromInputSchema(inputSchema, base.TypeScript)
	require.NoError(t, err)
	assert.Empty(t, schema.LoaderExtensions(schema.Nodes["Location"].NodeData))
}

func TestLoaderExtensionsForPrimaryAndUniqueKeys(t *testing.T) {
	withPostgresDialect(t)

	citext := func(name, storageKey string) *input.Field {
		return &input.Field{
			Name:       name,
			StorageKey: storageKey,
			Type:       &input.FieldType{DBType: input.String, PostgresType: "citext", DBExtension: "citext"},
		}
	}
	id := citext("id", "id")
	id.PrimaryKey = true
	node := &input.Node{
		Fields: []*input.Field{
			id,
			{Name: "workspaceID", Type: &input.FieldType{DBType: input.UUID}},
			citext("email", "contact_email"),
			citext("handle", "member_handle"),
			citext("label", "member_label"),
		},
		Constraints: []*input.Constraint{
			{Name: "workspace_email", Type: input.UniqueConstraint, Columns: []string{"workspaceID", "email"}},
		},
		Indices: []*input.Index{
			{Name: "workspace_handle", Unique: true, Columns: []string{"workspaceID", "handle"}},
			{Name: "workspace_label", Columns: []string{"workspaceID", "label"}},
		},
	}
	s, err := parseFromInputSchema(&input.Schema{
		Nodes: map[string]*input.Node{"Member": node},
		GlobalSchema: &input.GlobalSchema{
			DBExtensions: []*input.DBExtension{{Name: "citext", InstallSchema: "public"}},
		},
	}, base.TypeScript)
	require.NoError(t, err)
	assert.Equal(t, map[string]string{
		"id":            "citext",
		"contact_email": "citext",
		"member_handle": "citext",
	}, s.LoaderExtensions(s.Nodes["Member"].NodeData))
}

func TestDBExtensions(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			DBExtensions: []*input.DBExtension{
				{
					Name:          "postgis",
					ProvisionedBy: "ent",
					InstallSchema: "public",
				},
				{
					Name:          "vector",
					ProvisionedBy: "external",
					DropCascade:   true,
				},
			},
		},
	}

	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.NoError(t, err)

	dbExtensions := schema.DBExtensions()
	require.Len(t, dbExtensions, 2)
	assert.Equal(t, "postgis", dbExtensions[0].Name)
	assert.Equal(t, "ent", dbExtensions[0].ProvisionedBy)
	assert.Equal(t, "vector", dbExtensions[1].Name)
	assert.Equal(t, "external", dbExtensions[1].ProvisionedBy)
	assert.True(t, dbExtensions[1].DropCascade)
}

func TestDuplicateDBExtensionsInvalid(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			DBExtensions: []*input.DBExtension{
				{
					Name:          "postgis",
					ProvisionedBy: "ent",
				},
				{
					Name:          "POSTGIS",
					ProvisionedBy: "ent",
				},
			},
		},
	}

	_, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.EqualError(t, err, "duplicate db extension POSTGIS")
}

// TODO AssocEdgeBaseImport test based on what we do in ent.yml??

func TestGlobalEnum(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			GlobalFields: []*input.Field{
				{
					Name: "DayOfWeek",
					Type: &input.FieldType{
						Values:      []string{"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"},
						DBType:      input.StringEnum,
						Type:        "DayOfWeek",
						GraphQLType: "DayOfWeek",
					},
				},
			},
		},
	}
	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.Nil(t, err)
	assert.Len(t, schema.Nodes, 1)

	assert.Len(t, schema.Enums, 1)
	for _, enum := range schema.Enums {
		assert.NotNil(t, enum.Enum)
		assert.NotNil(t, enum.GQLEnum)
		assert.Equal(t, enum.Enum.Name, "DayOfWeek")
		assert.Equal(t, enum.GQLEnum.Name, "DayOfWeek")
	}

	assert.Len(t, schema.GetGlobalEnums(), 1)

	assert.Equal(t, schema.GetGlobalEnums()["DayOfWeek"], schema.Enums["DayOfWeek"])
	tsEnums := schema.Nodes["User"].NodeData.GetTSEnums()
	require.Len(t, tsEnums, 0)
}

func TestMultiGlobalEnum(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			GlobalFields: []*input.Field{
				{
					Name: "DayOfWeek",
					Type: &input.FieldType{
						Values:      []string{"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"},
						DBType:      input.StringEnum,
						Type:        "DayOfWeek",
						GraphQLType: "DayOfWeek",
					},
				},
				{
					Name: "notifTypes",
					Type: &input.FieldType{
						DBType:      input.StringEnum,
						Type:        "NotifType",
						GraphQLType: "NotifType",
						Values:      []string{"MOBILE", "WEB", "EMAIL"},
					},
					Nullable: true,
				},
			},
		},
	}
	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.Nil(t, err)
	assert.Len(t, schema.Nodes, 1)

	assert.Len(t, schema.Enums, 2)
	for _, enum := range schema.Enums {
		assert.NotNil(t, enum.Enum)
		assert.NotNil(t, enum.GQLEnum)
	}

	assert.Len(t, schema.GetGlobalEnums(), 2)

	assert.Equal(t, schema.GetGlobalEnums()["DayOfWeek"], schema.Enums["DayOfWeek"])
	assert.Equal(t, schema.GetGlobalEnums()["NotifType"], schema.Enums["NotifType"])

	tsEnums := schema.Nodes["User"].NodeData.GetTSEnums()
	require.Len(t, tsEnums, 0)
}

func TestGlobalEnumPlusNodes(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "DayOfWeek",
						Type: &input.FieldType{
							DBType:     input.StringEnum,
							GlobalType: "DayOfWeek",
						},
					},
				},
			},
			"Holiday": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "DayOfWeek",
						Type: &input.FieldType{
							DBType:     input.StringEnum,
							GlobalType: "DayOfWeek",
						},
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			GlobalFields: []*input.Field{
				{
					Name: "DayOfWeek",
					Type: &input.FieldType{
						Values:      []string{"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"},
						DBType:      input.StringEnum,
						Type:        "DayOfWeek",
						GraphQLType: "DayOfWeek",
					},
				},
			},
		},
	}
	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.Nil(t, err)
	assert.Len(t, schema.Nodes, 2)

	assert.Len(t, schema.Enums, 1)
	for _, enum := range schema.Enums {
		assert.NotNil(t, enum.Enum)
		assert.NotNil(t, enum.GQLEnum)
		assert.Equal(t, enum.Enum.Name, "DayOfWeek")
		assert.Equal(t, enum.GQLEnum.Name, "DayOfWeek")
	}

	assert.Len(t, schema.GetGlobalEnums(), 1)

	assert.Equal(t, schema.GetGlobalEnums()["DayOfWeek"], schema.Enums["DayOfWeek"])

	tsEnums := schema.Nodes["User"].NodeData.GetTSEnums()
	require.Len(t, tsEnums, 1)

	tsEnums2 := schema.Nodes["Holiday"].NodeData.GetTSEnums()
	require.Len(t, tsEnums2, 1)
}

func TestGlobalEnumPlusPatternAndNodes(t *testing.T) {
	inputSchema := &input.Schema{
		Patterns: map[string]*input.Pattern{
			"days": {
				Name: "days",
				Fields: []*input.Field{
					{
						Name: "DayOfWeek",
						Type: &input.FieldType{
							GlobalType: "DayOfWeek",
							DBType:     input.StringEnum,
						},
						PatternName: "days",
					},
				},
			},
		},
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "DayOfWeek",
						Type: &input.FieldType{
							DBType:     input.StringEnum,
							GlobalType: "DayOfWeek",
						},
						PatternName: "days",
					},
				},
			},
			"Holiday": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "DayOfWeek",
						Type: &input.FieldType{
							DBType:     input.StringEnum,
							GlobalType: "DayOfWeek",
						},
						PatternName: "days",
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			GlobalFields: []*input.Field{
				{
					Name: "DayOfWeek",
					Type: &input.FieldType{
						Values:      []string{"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"},
						DBType:      input.StringEnum,
						Type:        "DayOfWeek",
						GraphQLType: "DayOfWeek",
					},
				},
			},
		},
	}
	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.Nil(t, err)
	assert.Len(t, schema.Nodes, 2)

	assert.Len(t, schema.Enums, 1)
	for _, enum := range schema.Enums {
		assert.NotNil(t, enum.Enum)
		assert.NotNil(t, enum.GQLEnum)
		assert.Equal(t, enum.Enum.Name, "DayOfWeek")
		assert.Equal(t, enum.GQLEnum.Name, "DayOfWeek")
	}

	assert.Len(t, schema.GetGlobalEnums(), 1)

	assert.Equal(t, schema.GetGlobalEnums()["DayOfWeek"], schema.Enums["DayOfWeek"])

	tsEnums := schema.Nodes["User"].NodeData.GetTSEnums()
	require.Len(t, tsEnums, 1)

	tsEnums2 := schema.Nodes["Holiday"].NodeData.GetTSEnums()
	require.Len(t, tsEnums2, 1)
}

func TestGlobalEnumUsedNoGlobalSchema(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "DayOfWeek",
						Type: &input.FieldType{
							DBType:     input.StringEnum,
							GlobalType: "DayOfWeek",
						},
					},
				},
			},
			"Holiday": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "DayOfWeek",
						Type: &input.FieldType{
							DBType:     input.StringEnum,
							GlobalType: "DayOfWeek",
						},
					},
				},
			},
		},
	}
	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.NotNil(t, err)
	// ideally, there's a better error but this is fine
	require.Equal(t, err.Error(), "Enum DayOfWeek has no values")
	require.Nil(t, schema)
}

func TestGlobalStructPlusPatternAndNodes(t *testing.T) {
	inputSchema := &input.Schema{
		Patterns: map[string]*input.Pattern{
			"user_prefs": {
				Name: "user_prefs",
				Fields: []*input.Field{
					{
						Name: "userPrefs",
						Type: &input.FieldType{
							DBType:     input.JSONB,
							GlobalType: "UserPrefsField",
						},
					},
				},
			},
		},
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "UserPrefs",
						Type: &input.FieldType{
							DBType:     input.JSONB,
							GlobalType: "UserPrefsField",
						},
						PatternName: "user_prefs",
					},
				},
			},
			"Account": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "UserPrefs",
						Type: &input.FieldType{
							DBType:     input.JSONB,
							GlobalType: "UserPrefsField",
						},
						PatternName: "user_prefs",
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			GlobalFields: []*input.Field{
				{
					Name: "userPrefs",
					Type: &input.FieldType{
						DBType:      input.JSONB,
						Type:        "UserPrefsField",
						GraphQLType: "UserPrefsField",
						SubFields: []*input.Field{
							{
								Name: "finishedNux",
								Type: &input.FieldType{
									DBType: input.Boolean,
								},
								Nullable: true,
							},
							{
								Name: "enableNotifs",
								Type: &input.FieldType{
									DBType: input.Boolean,
								},
								Nullable: true,
							},
							{
								Name: "notifTypes",
								Type: &input.FieldType{
									DBType: input.List,
									ListElemType: &input.FieldType{
										Type:               "NotifType",
										GraphQLType:        "NotifType",
										DBType:             input.StringEnum,
										Values:             []string{"MOBILE", "WEB", "EMAIL"},
										DisableUnknownType: true,
									},
								},
								Nullable: true,
							},
						},
					},
				},
			},
		},
	}
	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.Nil(t, err)
	assert.Len(t, schema.Nodes, 2)

	require.Len(t, schema.CustomInterfaces, 1)

	ci := schema.CustomInterfaces["UserPrefsField"]
	require.NotNil(t, ci)
	require.Len(t, ci.Fields, 3)
	require.Len(t, ci.NonEntFields, 0)
	require.Len(t, ci.Children, 0)

	require.Len(t, ci.GetTSEnums(), 1)

	enum := ci.GetTSEnums()[0]
	require.Equal(t, enum.Name, "NotifType")
	validateEnumValuesEqual(t, enum, []string{"MOBILE", "WEB", "EMAIL"})

	assert.Len(t, schema.GetGlobalEnums(), 1)

	assert.Equal(t, schema.GetGlobalEnums()["NotifType"], schema.Enums["NotifType"])
}

func TestGlobalEnumUsedInStruct(t *testing.T) {
	inputSchema := &input.Schema{
		Nodes: map[string]*input.Node{
			"User": {
				Fields: []*input.Field{
					{
						Name: "id",
						Type: &input.FieldType{
							DBType: input.UUID,
						},
						PrimaryKey: true,
					},
					{
						Name: "userPrefs",
						Type: &input.FieldType{
							DBType:      input.JSONB,
							Type:        "UserPrefs",
							GraphQLType: "UserPrefs",
							SubFields: []*input.Field{
								{
									Name: "daysOff",
									Type: &input.FieldType{
										DBType: input.List,
										ListElemType: &input.FieldType{
											GlobalType: "DayOfWeek",
											DBType:     input.StringEnum,
										},
									},
									Nullable: true,
								},
							},
						},
					},
				},
			},
		},
		GlobalSchema: &input.GlobalSchema{
			GlobalFields: []*input.Field{
				{
					Name: "DayOfWeek",
					Type: &input.FieldType{
						Values:      []string{"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"},
						DBType:      input.StringEnum,
						Type:        "DayOfWeek",
						GraphQLType: "DayOfWeek",
					},
				},
			},
		},
	}
	schema, err := parseFromInputSchema(inputSchema, base.TypeScript)
	require.Nil(t, err)
	assert.Len(t, schema.Nodes, 1)

	userInfo := schema.Nodes["User"]
	require.NotNil(t, userInfo)

	assert.Len(t, schema.Enums, 1)
	for _, enum := range schema.Enums {
		assert.NotNil(t, enum.Enum)
		assert.NotNil(t, enum.GQLEnum)
		assert.Equal(t, enum.Enum.Name, "DayOfWeek")
		assert.Equal(t, enum.GQLEnum.Name, "DayOfWeek")
	}

	ci := schema.CustomInterfaces["UserPrefs"]
	require.NotNil(t, ci)
	require.Len(t, ci.Fields, 1)
	require.Len(t, ci.NonEntFields, 0)
	require.Len(t, ci.Children, 0)

	require.Len(t, ci.GetTSEnums(), 1)
	enum := ci.GetTSEnums()[0]
	require.Equal(t, enum.Name, "DayOfWeek")

	assert.Len(t, schema.GetGlobalEnums(), 1)

	assert.Equal(t, schema.GetGlobalEnums()["DayOfWeek"], schema.Enums["DayOfWeek"])
}

func TestExtensionBackedEdgeFields(t *testing.T) {
	withPostgresDialect(t)
	for _, derived := range []bool{false, true} {
		feature := &input.Field{Name: "feature", Type: &input.FieldType{DBType: input.String, Type: "Feature", GraphQLType: "Feature", PostgresType: "VECTOR(6)", DBExtension: "vector"}}
		extra := feature
		if derived {
			extra = &input.Field{Name: "source", Type: &input.FieldType{DBType: input.String}, DerivedFields: []*input.Field{feature}}
		}
		gs := &input.GlobalSchema{ExtraEdgeFields: []*input.Field{extra}}
		model := &input.Schema{GlobalSchema: gs, Nodes: map[string]*input.Node{"User": {
			Fields: []*input.Field{{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true}},
		}}}
		_, err := parseFromInputSchema(model, base.TypeScript)
		require.ErrorContains(t, err, "requires db extension vector to be declared")
		gs.DBExtensions = []*input.DBExtension{{Name: "vector"}}
		_, err = parseFromInputSchema(model, base.TypeScript)
		require.ErrorContains(t, err, "requires installSchema")
		gs.DBExtensions[0].InstallSchema = "Shared Addons"
		feature.Type.PostgresType = "public.vector(6)"
		_, err = parseFromInputSchema(model, base.TypeScript)
		require.ErrorContains(t, err, "unqualified extension type")
		feature.Type.PostgresType = "VECTOR(6)"
		gs.EdgeIndices = []*input.Index{{Name: "edge_idx", IndexType: "hnsw", Columns: []string{"feature"}, Ops: map[string]string{"feature": "VECTOR_L2_OPS"}, DBExtension: "vector"}}
		parsed, err := parseFromInputSchema(model, base.TypeScript)
		require.NoError(t, err)
		ref := parsed.OperatorClass(gs.EdgeIndices[0], "feature")
		require.NotNil(t, ref)
		require.Equal(t, "hnsw", ref.Method)
		require.Equal(t, `"Shared Addons".vector_l2_ops`, ref.QualifiedName())
		var found bool
		for _, f := range parsed.ExtraEdgeFields() {
			if f.FieldName == "feature" {
				found = true
				require.Equal(t, `"Shared Addons".vector(6)`, parsed.ExtensionType(f).QualifiedName())
			}
		}
		require.True(t, found)
	}
}
