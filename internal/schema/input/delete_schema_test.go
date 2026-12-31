package input

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWithoutNode(t *testing.T) {
	owner := &Field{Name: "ownerID", FieldEdge: &FieldEdge{Schema: "User"}}
	assoc := &AssocEdge{Name: "owners", SchemaName: "User"}
	test := func(n *Node, global *GlobalSchema, pattern *Pattern) *Schema {
		s := &Schema{Nodes: map[string]*Node{"Contact": n, "User": {Patterns: []string{"feedback"}}}, GlobalSchema: global}
		if pattern != nil {
			s.Patterns = map[string]*Pattern{"feedback": pattern}
		}
		return s
	}
	for name, s := range map[string]*Schema{
		"one way":   test(&Node{AssocEdges: []*AssocEdge{assoc}}, nil, nil),
		"node type": test(&Node{AssocEdges: []*AssocEdge{{Name: "owners", SchemaName: "user"}}}, nil, nil),
		"lowercase nested field": test(&Node{Fields: []*Field{{Name: "info", Type: &FieldType{
			SubFields: []*Field{{Name: "ownerID", FieldEdge: &FieldEdge{Schema: "user"}}},
		}}}}, nil, nil),
		"lowercase foreign key": test(&Node{Fields: []*Field{{Name: "ownerID", ForeignKey: &ForeignKey{Schema: "user"}}}}, nil, nil),
		"lowercase polymorphic": test(&Node{Fields: []*Field{{Name: "ownerID", Polymorphic: &PolymorphicOptions{Types: []string{"Other", "user"}}}}}, nil, nil),
		"group":                 test(&Node{AssocEdgeGroups: []*AssocEdgeGroup{{AssocEdges: []*AssocEdge{assoc}}}}, nil, nil),
		"nested":                test(&Node{Fields: []*Field{{Name: "info", Type: &FieldType{ListElemType: &FieldType{UnionFields: []*Field{{Name: "record", Type: &FieldType{SubFields: []*Field{owner}}}}}}}}}, nil, nil),
		"derived":               test(&Node{Fields: []*Field{{Name: "info", DerivedFields: []*Field{owner}}}}, nil, nil),
		"polymorphic":           test(&Node{Fields: []*Field{{Name: "ownerID", Polymorphic: &PolymorphicOptions{Types: []string{"User"}}}}}, nil, nil),
		"foreign key":           test(&Node{Fields: []*Field{{Name: "ownerID", ForeignKey: &ForeignKey{Schema: "User"}}}}, nil, nil),
		"global":                test(&Node{}, &GlobalSchema{GlobalEdges: []*AssocEdge{assoc}}, nil),
		"global field":          test(&Node{}, &GlobalSchema{GlobalFields: []*Field{owner}}, nil),
		"extra edge":            test(&Node{}, &GlobalSchema{ExtraEdgeFields: []*Field{owner}}, nil),
		"shared":                test(&Node{Patterns: []string{"feedback"}}, nil, &Pattern{AssocEdges: []*AssocEdge{assoc}}),
	} {
		t.Run(name, func(t *testing.T) {
			_, err := s.WithoutNode("User")
			require.ErrorContains(t, err, "User")
			require.Contains(t, s.Nodes, "User")
		})
	}
	s := test(&Node{Patterns: []string{"other"}}, nil, &Pattern{AssocEdges: []*AssocEdge{assoc}})
	s.Patterns["other"] = &Pattern{Name: "other"}
	remaining, err := s.WithoutNode("User")
	require.NoError(t, err)
	require.NotContains(t, remaining.Nodes, "User")
	require.NotContains(t, remaining.Patterns, "feedback")
	require.Contains(t, remaining.Patterns, "other")
	require.Contains(t, s.Patterns, "feedback")
	require.Contains(t, s.Nodes, "User")
}
