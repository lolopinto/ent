package tsimport

import (
	"path"
	"path/filepath"
	"strings"
)

func getImportPath(cfg Config, filePath, importPath string) (string, error) {
	if strings.HasPrefix(importPath, "./") || strings.HasPrefix(importPath, "../") || importPath == "." || importPath == ".." {
		return runtimePath(importPath), nil
	}
	if filePath == "" {
		return importPath, nil
	}

	// Handwritten metadata can use the same #src/ alias as application
	// imports. Generated code never needs an alias or a custom resolver.
	if strings.HasPrefix(importPath, "#src/") {
		importPath = strings.TrimPrefix(importPath, "#")
	}
	if !strings.HasPrefix(importPath, "src/") {
		return importPath, nil
	}
	wd := cfg.GetAbsPathToRoot()
	if !filepath.IsAbs(filePath) {
		filePath = filepath.Join(wd, filePath)
	}
	// Resolve a file before computing the relative path. A model and its
	// actions directory can share a name (user.ts and user/).
	target := filepath.Join(wd, runtimePath(importPath))
	rel, err := filepath.Rel(filepath.Dir(filePath), target)
	if err != nil {
		return "", err
	}
	rel = filepath.ToSlash(rel)
	if !strings.HasPrefix(rel, "../") {
		rel = "./" + rel
	}
	return rel, nil
}

// A trailing slash identifies a barrel. Other local specifiers are file
// stems, which may contain dots (e.g. "custom.edge" or "ent.config").
func runtimePath(spec string) string {
	if spec == "." || spec == ".." {
		spec += "/"
	}
	if strings.HasSuffix(spec, "/") {
		return spec + "index.js"
	}
	ext := path.Ext(spec)
	switch ext {
	case ".js", ".mjs", ".cjs", ".json":
		return spec
	case ".ts", ".tsx":
		return strings.TrimSuffix(spec, ext) + ".js"
	case ".mts", ".cts":
		return strings.TrimSuffix(spec, "ts") + "js"
	}
	return spec + ".js"
}

func getErrorPath(cfg Config, filePath string) string {
	wd := cfg.GetAbsPathToRoot()
	if !path.IsAbs(filePath) {
		return filePath
	}
	p, err := filepath.Rel(wd, filePath)
	if err != nil {
		// any error here isn't important, just return what we got
		return filePath
	}
	return p

}

func GetRelativePathForRoot(cfg Config, filePath string) string {
	return getErrorPath(cfg, filePath)
}
