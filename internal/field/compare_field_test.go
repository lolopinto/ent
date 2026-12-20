package field

import (
	"testing"

	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/edge"
	"github.com/lolopinto/ent/internal/enttype"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/require"
)

func TestCompareNonEntField(t *testing.T) {
	f := NewNonEntField(&codegenapi.DummyConfig{}, "f1", &enttype.IntegerType{}, true, true)
	f2 := NewNonEntField(&codegenapi.DummyConfig{}, "f1", &enttype.IntegerType{}, true, true)

	require.True(t, NonEntFieldEqual(f, f2))
}

func TestCompareUnequalNonEntField(t *testing.T) {
	f := NewNonEntField(&codegenapi.DummyConfig{}, "f1", &enttype.IntegerType{}, true, true)
	f2 := NewNonEntField(&codegenapi.DummyConfig{}, "f2", &enttype.IntegerType{}, true, true)

	require.False(t, NonEntFieldEqual(f, f2))
}

func TestCompareUnequalNonEntFieldType(t *testing.T) {
	f := NewNonEntField(&codegenapi.DummyConfig{}, "f1", &enttype.IntegerType{}, true, true)
	f2 := NewNonEntField(&codegenapi.DummyConfig{}, "f1", &enttype.StringType{}, true, true)

	require.False(t, NonEntFieldEqual(f, f2))
}

func TestQualifyingExtensionField(t *testing.T) {
	field := func(ext, typ string) map[string]*Field {
		return map[string]*Field{"embedding": {
			FieldName: "embedding", dbName: "embedding", dbExtension: ext, dbTypeOverride: typ,
		}}
	}
	old := field("vector", "vector(6)")
	qualified := field("vector", `"Shared ""Vectors""".vector(6)`)
	changes, err := compareFieldMap(old, qualified)
	require.NoError(t, err)
	require.Len(t, changes, 1)
	require.Equal(t, ExtensionTypeQualification{
		Column: "embedding", Before: "vector(6)", After: `"Shared ""Vectors""".vector(6)`,
	}, changes[0].ExtraInfo)

	for _, next := range []map[string]*Field{
		field("vector", `"extensions".vector(7)`),
		field("vector", `"extensions".halfvec(6)`),
		field("different", `"extensions".vector(6)`),
		field("vector", `"extensions".other.vector(6)`),
	} {
		_, err := compareFieldMap(old, next)
		require.Error(t, err)
	}
	_, err = compareFieldMap(qualified, field("vector", `"other".vector(6)`))
	require.Error(t, err)
}

func TestCompareField(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
	}
	f2 := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
	}
	require.True(t, FieldEqual(f, f2))
}

func TestCompareUnequalField(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
	}
	f2 := &Field{
		FieldName: "name",
		nullable:  true,
		fieldType: &enttype.TimeType{},
	}
	require.False(t, FieldEqual(f, f2))
}

func TestPolymorphicField(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		polymorphic: &input.PolymorphicOptions{
			Types: []string{"user"},
		},
	}
	f2 := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		polymorphic: &input.PolymorphicOptions{
			Types: []string{"user"},
		},
	}
	require.True(t, FieldEqual(f, f2))
}

func TestUnequalPolymorphicField(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		polymorphic: &input.PolymorphicOptions{
			Types: []string{"user"},
		},
	}
	f2 := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		polymorphic: &input.PolymorphicOptions{
			Types:              []string{"user"},
			DisableBuilderType: true,
		},
	}
	require.False(t, FieldEqual(f, f2))
}

func TestForeignKeyField(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fkey: &ForeignKeyInfo{
			Schema: "User",
			Field:  "id",
		},
	}
	f2 := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fkey: &ForeignKeyInfo{
			Schema: "User",
			Field:  "id",
		},
	}
	require.True(t, FieldEqual(f, f2))
}

func TestUnequalForeignKeyField(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fkey: &ForeignKeyInfo{
			Schema: "User",
			Field:  "id",
		},
	}
	f2 := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fkey: &ForeignKeyInfo{
			Schema:       "User",
			Field:        "id",
			DisableIndex: true,
		},
	}
	require.False(t, FieldEqual(f, f2))
}

func TestFieldEdgeWithInverse(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fieldEdge: &base.FieldEdgeInfo{
			Schema: "User",
			InverseEdge: &input.InverseFieldEdge{
				Name: "CreatedEvents",
			},
		},
	}
	f2 := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fieldEdge: &base.FieldEdgeInfo{
			Schema: "User",
			InverseEdge: &input.InverseFieldEdge{
				Name: "CreatedEvents",
			},
		},
	}
	require.True(t, FieldEqual(f, f2))
}

func TestFieldEdgeWithUnequalInverse(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fieldEdge: &base.FieldEdgeInfo{
			Schema: "User",
			InverseEdge: &input.InverseFieldEdge{
				Name: "CreatedEvents",
			},
		},
	}
	f2 := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fieldEdge: &base.FieldEdgeInfo{
			Schema: "User",
			InverseEdge: &input.InverseFieldEdge{
				Name:            "CreatedEvents",
				HideFromGraphQL: true,
			},
		},
	}
	require.False(t, FieldEqual(f, f2))
}

func TestFieldEdgeWithPolymorphic(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fieldEdge: &base.FieldEdgeInfo{
			Schema: "User",
			Polymorphic: &base.PolymorphicOptions{
				PolymorphicOptions: &input.PolymorphicOptions{
					Types: []string{"user"},
				},
				Unique: true,
			},
		},
	}
	f2 := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fieldEdge: &base.FieldEdgeInfo{
			Schema: "User",
			Polymorphic: &base.PolymorphicOptions{
				PolymorphicOptions: &input.PolymorphicOptions{
					Types: []string{"user"},
				},
				Unique: true,
			},
		},
	}
	require.True(t, FieldEqual(f, f2))
}

func TestFieldEdgeWithUnequalPolymorphic(t *testing.T) {
	f := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fieldEdge: &base.FieldEdgeInfo{
			Schema: "User",
			Polymorphic: &base.PolymorphicOptions{
				PolymorphicOptions: &input.PolymorphicOptions{
					Types: []string{"user"},
				},
				Unique: true,
			},
		},
	}
	f2 := &Field{
		FieldName: "name",
		fieldType: &enttype.TimeType{},
		fieldEdge: &base.FieldEdgeInfo{
			Schema: "User",
			Polymorphic: &base.PolymorphicOptions{
				PolymorphicOptions: &input.PolymorphicOptions{
					Types: []string{"user"},
				},
				Unique:        true,
				NodeTypeField: "User",
			},
		},
	}
	require.False(t, FieldEqual(f, f2))
}

func TestFieldWithInverseEdge(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(
		&codegenapi.DummyConfig{},
		"User", &input.AssocEdge{
			Name:       "CreatedEvents",
			SchemaName: "Event",
		})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(
		&codegenapi.DummyConfig{},
		"User", &input.AssocEdge{
			Name:       "CreatedEvents",
			SchemaName: "Event",
		})
	require.Nil(t, err)

	f := &Field{
		FieldName:   "name",
		fieldType:   &enttype.TimeType{},
		inverseEdge: edge1,
	}
	f2 := &Field{
		FieldName:   "name",
		fieldType:   &enttype.TimeType{},
		inverseEdge: edge2,
	}
	require.True(t, FieldEqual(f, f2))
}

func TestFieldWithUnequalInverseEdge(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(
		&codegenapi.DummyConfig{},
		"User", &input.AssocEdge{
			Name:       "CreatedEvents",
			SchemaName: "Event",
		})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(
		&codegenapi.DummyConfig{},
		"User", &input.AssocEdge{
			Name:       "eventsCreated",
			SchemaName: "Event",
		})
	require.Nil(t, err)

	f := &Field{
		FieldName:   "name",
		fieldType:   &enttype.TimeType{},
		inverseEdge: edge1,
	}
	f2 := &Field{
		FieldName:   "name",
		fieldType:   &enttype.TimeType{},
		inverseEdge: edge2,
	}
	require.False(t, FieldEqual(f, f2))
}

func TestFieldWithEqualServerDefault(t *testing.T) {
	def := "true"
	f := &Field{
		FieldName:    "name",
		fieldType:    &enttype.TimeType{},
		defaultValue: &def,
	}
	f2 := &Field{
		FieldName:    "name",
		fieldType:    &enttype.TimeType{},
		defaultValue: &def,
	}
	require.True(t, FieldEqual(f, f2))
}

func TestFieldWithEqualServerDefaultDate(t *testing.T) {
	def := "2020-01-01"
	f := &Field{
		FieldName:    "date",
		fieldType:    &enttype.TimeType{},
		defaultValue: &def,
	}
	f2 := &Field{
		FieldName:    "date",
		fieldType:    &enttype.TimeType{},
		defaultValue: &def,
	}
	require.True(t, FieldEqual(f, f2))
}

func TestFieldWithUnEqualServerDefaultDate(t *testing.T) {
	def1 := "2020-01-01"
	def2 := "2020-01-02"
	f := &Field{
		FieldName:    "date",
		fieldType:    &enttype.TimeType{},
		defaultValue: &def1,
	}
	f2 := &Field{
		FieldName:    "date",
		fieldType:    &enttype.TimeType{},
		defaultValue: &def2,
	}
	require.False(t, FieldEqual(f, f2))
}

func TestFieldWithNoServerDefault2(t *testing.T) {
	def1 := "2020-01-01"
	f := &Field{
		FieldName:    "date",
		fieldType:    &enttype.TimeType{},
		defaultValue: &def1,
	}
	f2 := &Field{
		FieldName: "date",
		fieldType: &enttype.TimeType{},
	}
	require.False(t, FieldEqual(f, f2))
}

func TestFieldWithNoServerDefault1(t *testing.T) {
	def2 := "2020-01-01"
	f := &Field{
		FieldName: "date",
		fieldType: &enttype.TimeType{},
	}
	f2 := &Field{
		FieldName:    "date",
		fieldType:    &enttype.TimeType{},
		defaultValue: &def2,
	}
	require.False(t, FieldEqual(f, f2))
}

func TestCompareDBOnlyField(t *testing.T) {
	visible := &Field{FieldName: "secret", fieldType: &enttype.StringType{}}
	hidden := &Field{FieldName: "secret", fieldType: &enttype.StringType{}, dbOnly: true}
	require.False(t, FieldEqual(visible, hidden))
	require.False(t, FieldEqual(hidden, visible))
	require.True(t, FieldEqual(hidden, hidden))
}

func TestCompareImmutableField(t *testing.T) {
	mutable := &Field{FieldName: "secret", fieldType: &enttype.StringType{}}
	immutable := &Field{FieldName: "secret", fieldType: &enttype.StringType{}, immutable: true}
	require.False(t, FieldEqual(mutable, immutable))
	require.False(t, FieldEqual(immutable, mutable))
	require.True(t, FieldEqual(immutable, immutable))
}
