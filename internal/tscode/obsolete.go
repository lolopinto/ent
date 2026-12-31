package tscode

import (
	"sort"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/schema"
)

// ObsoleteEditableFiles compares write-once outputs by path. Several nodes
// may own the same pattern query, and removing a whole pattern doesn't emit
// individual RemoveEdge changes.
func ObsoleteEditableFiles(cfg *codegen.Config, before, after *schema.Schema) []string {
	files := editableFiles(cfg, before)
	for name := range editableFiles(cfg, after) {
		delete(files, name)
	}
	var obsolete []string
	for name := range files {
		obsolete = append(obsolete, name)
	}
	sort.Strings(obsolete)
	return obsolete
}

func editableFiles(cfg *codegen.Config, s *schema.Schema) map[string]bool {
	files := make(map[string]bool)
	for _, info := range s.Nodes {
		if !info.ShouldCodegen {
			continue
		}
		n := info.NodeData
		files[getFilePathForModelFile(cfg, n)] = true
		for _, a := range n.ActionInfo.Actions {
			files[getFilePathForActionFile(cfg, n, a.GetActionName())] = true
		}
		for _, e := range n.EdgeInfo.Associations {
			files[getFilePathForEdgeQueryFile(cfg, n, e.TsEdgeQueryName())] = true
		}
		for _, e := range n.EdgeInfo.GetEdgesForIndexLoader() {
			files[getFilePathForEdgeQueryFile(cfg, n, e.TsEdgeQueryName())] = true
		}
	}
	for _, p := range s.Patterns {
		if p.HasMixin() {
			files[getFilePathForMixin(cfg, p.Name)] = true
		}
		for _, e := range p.AssocEdges {
			files[getFilePathForPatternAssocEdgeQueryFile(cfg, p, e.TsEdgeQueryName())] = true
		}
	}
	return files
}
