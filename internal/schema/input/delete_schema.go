package input

import (
	"encoding/json"
	"fmt"
	"slices"

	"github.com/lolopinto/ent/internal/names"
)

// WithoutNode builds an isolated input for a fresh parse. Never hide the live
// source, even temporarily: codegen treats a missing file as a table deletion.
func (s *Schema) WithoutNode(name string) (*Schema, error) {
	if s.Nodes[name] == nil {
		return nil, fmt.Errorf("schema %s is not defined", name)
	}
	// Parsing can mutate input fields. Use the same representation as the
	// codegen snapshot so the original graph stays intact for comparison.
	b, err := json.Marshal(s)
	if err != nil {
		return nil, err
	}
	next, err := ParseSchema(b)
	if err != nil {
		return nil, err
	}
	delete(next.Nodes, name)
	used := map[string]bool{}
	for _, node := range next.Nodes {
		for _, pattern := range node.Patterns {
			used[pattern] = true
		}
	}
	for key := range next.Patterns {
		if !used[key] {
			delete(next.Patterns, key)
		}
	}
	if err := next.checkRemovedReferences(name); err != nil {
		return nil, err
	}
	return next, nil
}

// Graph resolution can defer one-way and embedded references until generation.
// A destructive operation needs to reject them before any migration.
func (s *Schema) checkRemovedReferences(name string) error {
	check := func(owner string, edges []*AssocEdge, fields []*Field) error {
		for _, e := range edges {
			// Match edge.GetEntConfigFromName, including NodeType values.
			if names.ToClassType(e.SchemaName) == name {
				return fmt.Errorf("cannot delete %s: %s edge %s still references it", name, owner, e.Name)
			}
		}
		for _, f := range fields {
			if err := f.checkRemovedReference(owner, name); err != nil {
				return err
			}
		}
		return nil
	}
	for key, node := range s.Nodes {
		if err := check(key, node.AssocEdges, node.Fields); err != nil {
			return err
		}
		for _, group := range node.AssocEdgeGroups {
			if err := check(key+"."+group.Name, group.AssocEdges, nil); err != nil {
				return err
			}
		}
	}
	for key, pattern := range s.Patterns {
		if err := check(key, pattern.AssocEdges, pattern.Fields); err != nil {
			return err
		}
	}
	if g := s.GlobalSchema; g != nil {
		if err := check("global schema", g.GlobalEdges, g.GlobalFields); err != nil {
			return err
		}
		return check("global edge", nil, g.ExtraEdgeFields)
	}
	return nil
}

func (f *Field) checkRemovedReference(owner, name string) error {
	path := owner + "." + f.Name
	matches := func(ref string) bool { return names.ToClassType(ref) == name }
	if (f.FieldEdge != nil && matches(f.FieldEdge.Schema)) ||
		(f.ForeignKey != nil && matches(f.ForeignKey.Schema)) ||
		(f.Polymorphic != nil && slices.ContainsFunc(f.Polymorphic.Types, matches)) {
		return fmt.Errorf("cannot delete %s: %s still references it", name, path)
	}
	children := slices.Clone(f.DerivedFields)
	for t := f.Type; t != nil; t = t.ListElemType {
		children = append(children, t.SubFields...)
		children = append(children, t.UnionFields...)
	}
	for _, child := range children {
		if err := child.checkRemovedReference(path, name); err != nil {
			return err
		}
	}
	return nil
}
