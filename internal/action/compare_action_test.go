package action

import (
	"testing"

	"github.com/lolopinto/ent/ent"
	"github.com/lolopinto/ent/internal/codegen/codegenapi"
	"github.com/lolopinto/ent/internal/codegen/nodeinfo"
	"github.com/lolopinto/ent/internal/edge"
	"github.com/lolopinto/ent/internal/enttype"
	"github.com/lolopinto/ent/internal/field"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/customtype"
	"github.com/lolopinto/ent/internal/schema/enum"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/stretchr/testify/require"
)

func TestCompareCreateAction(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareEditAction(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&editActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&editActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareDeleteAction(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&deleteActionType{},
		&actionOptions{},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&deleteActionType{},
		&actionOptions{},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareDeleteActionWithNonEntFields(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&deleteActionType{},
		&actionOptions{
			nonEntFields: []*field.NonEntField{
				field.NewNonEntField(
					&codegenapi.DummyConfig{},
					"log",
					&enttype.BoolType{},
					false,
					false,
				),
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&deleteActionType{},
		&actionOptions{
			nonEntFields: []*field.NonEntField{
				field.NewNonEntField(
					&codegenapi.DummyConfig{},
					"log",
					&enttype.BoolType{},
					false,
					false,
				),
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareDiffActions(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&editActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareCreateActionWithDiffFields(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
				field.NewFieldFromNameAndType("last_name", &enttype.StringType{}),
			},
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareAddEdgeAction(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "createdEvents",
	})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "createdEvents",
	})
	require.Nil(t, err)

	a1 := createEdgeActionWithOptions(
		"User",
		edge1,
		&addEdgeActionType{},
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action: "ent.AddEdgeAction",
			},
		},
	)

	a2 := createEdgeActionWithOptions(
		"User",
		edge2,
		&addEdgeActionType{},
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action: "ent.AddEdgeAction",
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareRemoveEdgeAction(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "createdEvents",
	})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "createdEvents",
	})
	require.Nil(t, err)

	a1 := createEdgeActionWithOptions(
		"User",
		edge1,
		&removeEdgeActionType{},
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action: "ent.RemoveEdgeAction",
			},
		},
	)

	a2 := createEdgeActionWithOptions(
		"User",
		edge2,
		&removeEdgeActionType{},
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action: "ent.RemoveEdgeAction",
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareEdgeActionInputName(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "createdEvents",
	})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "createdEvents",
	})
	require.Nil(t, err)

	a1 := createEdgeActionWithOptions(
		"User",
		edge1,
		&addEdgeActionType{},
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action:          "ent.AddEdgeAction",
				CustomInputName: "AddCreatedEventInput",
			},
		},
	)

	a2 := createEdgeActionWithOptions(
		"User",
		edge2,
		&addEdgeActionType{},
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action:          "ent.AddEdgeAction",
				CustomInputName: "AddCreatedEventInput",
			},
		},
	)

	require.Equal(t, "AddCreatedEventInput", a1.GetActionInputName())
	require.Equal(t, "AddCreatedEventInput", a1.GetGraphQLInputName())
	require.True(t, ActionEqual(a1, a2))
}

func TestCompareUnequalEdgeActionInputName(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "createdEvents",
	})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "createdEvents",
	})
	require.Nil(t, err)

	a1 := createEdgeActionWithOptions(
		"User",
		edge1,
		&addEdgeActionType{},
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action:          "ent.AddEdgeAction",
				CustomInputName: "AddCreatedEventInput",
			},
		},
	)

	a2 := createEdgeActionWithOptions(
		"User",
		edge2,
		&addEdgeActionType{},
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action:          "ent.AddEdgeAction",
				CustomInputName: "AddCreatedEventInput2",
			},
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareActionName(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customActionName: "CreateFooAction",
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customActionName: "CreateFooAction",
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareUnequalActionName(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customActionName: "CreateFooAction",
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customActionName: "CreateFooAction2",
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareGraphQLName(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customGraphQLName: "fooCreate",
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customGraphQLName: "fooCreate",
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareUnequalGraphQLName(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customGraphQLName: "fooCreate",
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customGraphQLName: "fooCreate2",
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareInputName(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customInputName: "CreateFooInput",
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customInputName: "CreateFooInput",
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareUnequalInputName(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customInputName: "CreateFooInput",
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customInputName: "CreateFooInput2",
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareExposeToGraphQL(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			hideFromGraphQL: true,
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			hideFromGraphQL: true,
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareUnequalExposeToGraphQL(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			hideFromGraphQL: true,
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareTsEnums(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			tsEnums: []*enum.Enum{
				{
					Name: "AccountStatus",
					Values: []*enum.Data{
						{
							Name:  "Deactivated",
							Value: "deactivated",
						},
						{
							Name:  "Disabled",
							Value: "disabled",
						},
						{
							Name:  "Confirmed",
							Value: "confirmed",
						},
					},
					Imported: true,
				},
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			tsEnums: []*enum.Enum{
				{
					Name: "AccountStatus",
					Values: []*enum.Data{
						{
							Name:  "Deactivated",
							Value: "deactivated",
						},
						{
							Name:  "Disabled",
							Value: "disabled",
						},
						{
							Name:  "Confirmed",
							Value: "confirmed",
						},
					},
					Imported: true,
				},
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareUnequalTsEnums(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			tsEnums: []*enum.Enum{
				{
					Name: "AccountStatus",
					Values: []*enum.Data{
						{
							Name:  "Deactivated",
							Value: "deactivated",
						},
						{
							Name:  "Disabled",
							Value: "disabled",
						},
						{
							Name:  "Confirmed",
							Value: "confirmed",
						},
					},
					Imported: true,
				},
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			tsEnums: []*enum.Enum{
				{
					Name: "AccountStatus",
					Values: []*enum.Data{
						{
							Name:  "Deactivated",
							Value: "deactivated",
						},
						{
							Name:  "Disabled",
							Value: "disabled",
						},
						{
							Name:  "Verified",
							Value: "verified",
						},
						{
							Name:  "Unverified",
							Value: "unverified",
						},
					},
					Imported: true,
				},
			},
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareGQLEnums(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			gqlEnums: []*enum.GQLEnum{
				{
					Name: "AccountStatus",
					Type: "AccountStatus",
					Values: []*enum.Data{
						{
							Name:  "DEACTIVATED",
							Value: "deactivated",
						},
						{
							Name:  "DISABLED",
							Value: "disabled",
						},
						{
							Name:  "CONFIRMED",
							Value: "confirmed",
						},
					},
				},
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			gqlEnums: []*enum.GQLEnum{
				{
					Name: "AccountStatus",
					Type: "AccountStatus",
					Values: []*enum.Data{
						{
							Name:  "DEACTIVATED",
							Value: "deactivated",
						},
						{
							Name:  "DISABLED",
							Value: "disabled",
						},
						{
							Name:  "CONFIRMED",
							Value: "confirmed",
						},
					},
				},
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareUnequalGQLEnums(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			gqlEnums: []*enum.GQLEnum{
				{
					Name: "AccountStatus",
					Type: "AccountStatus",
					Values: []*enum.Data{
						{
							Name:  "DEACTIVATED",
							Value: "deactivated",
						},
						{
							Name:  "DISABLED",
							Value: "disabled",
						},
						{
							Name:  "CONFIRMED",
							Value: "confirmed",
						},
					},
				},
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			gqlEnums: []*enum.GQLEnum{
				{
					Name: "AccountStatus",
					Type: "AccountStatus",
					Values: []*enum.Data{
						{
							Name:  "DEACTIVATED",
							Value: "deactivated",
						},
						{
							Name:  "DISABLED",
							Value: "disabled",
						},
						{
							Name:  "UNVERIFIED",
							Value: "unverified",
						},
						{
							Name:  "VERIFIED",
							Value: "verified",
						},
					},
				},
			},
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareCustomInterfaces(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customInterfaces: map[string]*customtype.CustomInterface{
				"Foo": {
					TSType:  "Foo",
					GQLName: "Foo",
					Fields: []*field.Field{
						{
							FieldName: "Foo",
						},
					},
				},
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customInterfaces: map[string]*customtype.CustomInterface{
				"Foo": {
					TSType:  "Foo",
					GQLName: "Foo",
					Fields: []*field.Field{
						{
							FieldName: "Foo",
						},
					},
				},
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareUnequalCustomInterfaces(t *testing.T) {
	a1 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customInterfaces: map[string]*customtype.CustomInterface{
				"Foo": {
					TSType:  "Foo",
					GQLName: "GQLFoo",
					Fields: []*field.Field{
						{
							FieldName: "Foo",
						},
					},
				},
			},
		},
	)

	a2 := createNodeActionWithOptions(
		"User",
		&createActionType{},
		&actionOptions{
			fields: []*field.Field{
				field.NewFieldFromNameAndType("first_name", &enttype.StringType{}),
			},
			customInterfaces: map[string]*customtype.CustomInterface{
				"Foo": {
					TSType:  "Foo",
					GQLName: "Foo",
					Fields: []*field.Field{
						{
							FieldName: "Foo",
						},
					},
				},
			},
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareEdgeGroupAction(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "Declined",
	})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "Attending",
	})
	require.Nil(t, err)
	assocEdgeGroup := &edge.AssociationEdgeGroup{
		GroupName:         "rsvps",
		GroupStatusName:   "rsvpStatus",
		TSGroupStatusName: "rsvpStatus",
		ConstType:         "EventRsvpStatus",
		NodeInfo:          nodeinfo.GetNodeInfo("event"),
		DestNodeInfo:      nodeinfo.GetNodeInfo("user"),
		Edges: map[string]*edge.AssociationEdge{
			"attending": edge2,
			"declined":  edge1,
		},
		StatusEnums: []string{"attending", "declined"},
	}

	a1 := createEdgeGroupActionWithOptions(
		"User",
		assocEdgeGroup,
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action: "ent.EdgeGroupAction",
			},
		},
	)

	a2 := createEdgeGroupActionWithOptions(
		"User",
		assocEdgeGroup,
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action: "ent.EdgeGroupAction",
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

func TestCompareEdgeGroupActionInputName(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "Declined",
	})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "Attending",
	})
	require.Nil(t, err)
	assocEdgeGroup := &edge.AssociationEdgeGroup{
		GroupName:         "rsvps",
		GroupStatusName:   "rsvpStatus",
		TSGroupStatusName: "rsvpStatus",
		ConstType:         "EventRsvpStatus",
		NodeInfo:          nodeinfo.GetNodeInfo("event"),
		DestNodeInfo:      nodeinfo.GetNodeInfo("user"),
		Edges: map[string]*edge.AssociationEdge{
			"attending": edge2,
			"declined":  edge1,
		},
		StatusEnums: []string{"attending", "declined"},
	}

	a1 := createEdgeGroupActionWithOptions(
		"User",
		assocEdgeGroup,
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action:          "ent.EdgeGroupAction",
				CustomInputName: "SetRsvpStatusInput",
			},
		},
	)

	a2 := createEdgeGroupActionWithOptions(
		"User",
		assocEdgeGroup,
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action:          "ent.EdgeGroupAction",
				CustomInputName: "SetRsvpStatusInput",
			},
		},
	)

	require.Equal(t, "SetRsvpStatusInput", a1.GetActionInputName())
	require.Equal(t, "SetRsvpStatusInput", a1.GetGraphQLInputName())
	require.True(t, ActionEqual(a1, a2))
}

func TestCompareUnequalEdgeGroupActionInputName(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "Declined",
	})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "Attending",
	})
	require.Nil(t, err)
	assocEdgeGroup := &edge.AssociationEdgeGroup{
		GroupName:         "rsvps",
		GroupStatusName:   "rsvpStatus",
		TSGroupStatusName: "rsvpStatus",
		ConstType:         "EventRsvpStatus",
		NodeInfo:          nodeinfo.GetNodeInfo("event"),
		DestNodeInfo:      nodeinfo.GetNodeInfo("user"),
		Edges: map[string]*edge.AssociationEdge{
			"attending": edge2,
			"declined":  edge1,
		},
		StatusEnums: []string{"attending", "declined"},
	}

	a1 := createEdgeGroupActionWithOptions(
		"User",
		assocEdgeGroup,
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action:          "ent.EdgeGroupAction",
				CustomInputName: "SetRsvpStatusInput",
			},
		},
	)

	a2 := createEdgeGroupActionWithOptions(
		"User",
		assocEdgeGroup,
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action:          "ent.EdgeGroupAction",
				CustomInputName: "SetRsvpStatusInput2",
			},
		},
	)

	require.False(t, ActionEqual(a1, a2))
}

func TestCompareUnequalEdgeGroupAction(t *testing.T) {
	edge1, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "Declined",
	})
	require.Nil(t, err)
	edge2, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "Attending",
	})
	require.Nil(t, err)
	edge3, err := edge.AssocEdgeFromInput(&codegenapi.DummyConfig{}, "user", &input.AssocEdge{
		SchemaName: "User",
		Name:       "Maybe",
	})

	require.Nil(t, err)
	assocEdgeGroup := &edge.AssociationEdgeGroup{
		GroupName:         "rsvps",
		GroupStatusName:   "rsvpStatus",
		TSGroupStatusName: "rsvpStatus",
		ConstType:         "EventRsvpStatus",
		NodeInfo:          nodeinfo.GetNodeInfo("event"),
		DestNodeInfo:      nodeinfo.GetNodeInfo("user"),
		Edges: map[string]*edge.AssociationEdge{
			"maybe":     edge3,
			"attending": edge2,
			"declined":  edge1,
		},
		StatusEnums: []string{"attending", "declined", "maybe"},
	}

	a1 := createEdgeGroupActionWithOptions(
		"User",
		assocEdgeGroup,
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action: "ent.EdgeGroupAction",
			},
		},
	)

	a2 := createEdgeGroupActionWithOptions(
		"User",
		assocEdgeGroup,
		&actionOptions{
			edgeAction: &edge.EdgeAction{
				Action: "ent.EdgeGroupAction",
			},
		},
	)

	require.True(t, ActionEqual(a1, a2))
}

type actionOptions struct {
	customActionName, customGraphQLName, customInputName string
	hideFromGraphQL                                      bool
	fields                                               []*field.Field
	nonEntFields                                         []*field.NonEntField
	edgeAction                                           *edge.EdgeAction
	tsEnums                                              []*enum.Enum
	gqlEnums                                             []*enum.GQLEnum
	customInterfaces                                     map[string]*customtype.CustomInterface
}

func createNodeActionWithOptions(
	nodeName string,
	typ concreteNodeActionType,
	opt *actionOptions) Action {
	ci := getCommonInfo(
		&codegenapi.DummyConfig{},
		nodeName,
		typ,
		opt.customActionName,
		opt.customGraphQLName,
		opt.customInputName,
		!opt.hideFromGraphQL,
		"",
		opt.fields,
		opt.nonEntFields,
		&option{},
	)
	ci.tsEnums = opt.tsEnums
	ci.gqlEnums = opt.gqlEnums
	ci.customInterfaces = opt.customInterfaces
	return typ.getAction(ci)
}

func createEdgeActionWithOptions(nodeName string, assocEdge *edge.AssociationEdge, typ concreteEdgeActionType, opt *actionOptions) Action {
	ci := getCommonInfoForEdgeAction(
		&codegenapi.DummyConfig{},
		nodeName,
		assocEdge,
		typ,
		opt.edgeAction,
		base.TypeScript,
	)
	ci.tsEnums = opt.tsEnums
	ci.gqlEnums = opt.gqlEnums
	ci.customInterfaces = opt.customInterfaces
	ci.NonEntFields = opt.nonEntFields
	return typ.getAction(ci)
}

func createEdgeGroupActionWithOptions(nodeName string, edgeGroup *edge.AssociationEdgeGroup, opt *actionOptions) Action {
	typ := groupEdgeActionType{}
	ci := getCommonInfoForGroupEdgeAction(
		&codegenapi.DummyConfig{},
		nodeName,
		edgeGroup,
		&typ,
		opt.edgeAction,
		base.TypeScript,
		opt.nonEntFields,
	)
	ci.tsEnums = opt.tsEnums
	ci.gqlEnums = opt.gqlEnums
	ci.customInterfaces = opt.customInterfaces
	return typ.getAction(ci)
}

func TestTransactionScopeChangesAction(t *testing.T) {
	parse := func(scope string) *ActionInfo {
		t.Helper()
		info, err := ParseFromInputNode(&codegenapi.DummyConfig{}, "Account", &input.Node{
			Fields: []*input.Field{
				{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
				{Name: "balance", Type: &input.FieldType{DBType: input.Int}},
			},
			Actions: []*input.Action{{Operation: ent.MutationsAction, TransactionScope: scope}},
			AssocEdges: []*input.AssocEdge{{
				Name: "watchers", SchemaName: "User",
				EdgeActions: []*input.EdgeAction{{Operation: ent.AddEdgeAction, TransactionScope: scope}},
			}},
		}, base.TypeScript)
		require.NoError(t, err)
		return info
	}

	ordinary := parse("")
	scoped := parse("serializable")
	require.Len(t, scoped.Actions, 4)
	for _, a := range scoped.Actions {
		require.Equal(t, "serializable", a.GetTransactionScope(), a.GetActionName())
		require.False(t, ActionEqual(a, ordinary.GetByName(a.GetActionName())), a.GetActionName())
	}
}

func TestUnsupportedTransactionScope(t *testing.T) {
	_, err := ParseFromInputNode(&codegenapi.DummyConfig{}, "Account", &input.Node{
		Actions: []*input.Action{{Operation: ent.CreateAction, TransactionScope: "invalid"}},
	}, base.TypeScript)
	require.ErrorContains(t, err, "unsupported transactionScope")
}

func TestTransactionScopeRejectsCanFail(t *testing.T) {
	for _, op := range []ent.ActionOperation{ent.EditAction, ent.MutationsAction, ent.AddEdgeAction, ent.EdgeGroupAction} {
		a := &input.Action{Operation: op, TransactionScope: "serializable", CanFail: true}
		t.Run(a.GetTSStringOperation(), func(t *testing.T) {
			node := &input.Node{Fields: []*input.Field{
				{Name: "id", Type: &input.FieldType{DBType: input.UUID}, PrimaryKey: true},
				{Name: "balance", Type: &input.FieldType{DBType: input.Int}},
			}}
			edge := &input.EdgeAction{Operation: op, TransactionScope: "serializable", CanFail: true}
			switch op {
			case ent.AddEdgeAction:
				node.AssocEdges = []*input.AssocEdge{{
					Name: "watchers", SchemaName: "User", EdgeActions: []*input.EdgeAction{edge},
				}}
			case ent.EdgeGroupAction:
				node.AssocEdgeGroups = []*input.AssocEdgeGroup{{
					Name: "reviews", GroupStatusName: "ReviewStatus", EdgeAction: edge,
					AssocEdges: []*input.AssocEdge{
						{Name: "approved", SchemaName: "User"},
						{Name: "rejected", SchemaName: "User"},
					},
				}}
			default:
				node.Actions = []*input.Action{a}
			}
			_, err := ParseFromInputNode(&codegenapi.DummyConfig{}, "Account", node, base.TypeScript)
			require.ErrorContains(t, err, "transactionScope")
			require.ErrorContains(t, err, "__canFailBETA")
		})
	}
}
