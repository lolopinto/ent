package tsimport

import (
	"path"
	"path/filepath"
	"strings"
)

// always src/
// may eventually be something else but we don't support that yet
var prefix = "src/"

func getImportPath(cfg Config, filePath, importPath string) (string, error) {
	explicit := cfg.ExplicitImportExtensions()
	if strings.HasPrefix(importPath, "./") || strings.HasPrefix(importPath, "../") || importPath == "." || importPath == ".." {
		if explicit {
			return runtimePath(importPath), nil
		}
		return importPath, nil
	}
	if !cfg.ShouldUseRelativePaths() || filePath == "" || !strings.HasPrefix(importPath, prefix) {
		return importPath, nil
	}

	// Resolve a file before computing the relative path. A model and its
	// actions directory can share a name (user.ts and user/).
	if explicit {
		importPath = runtimePath(importPath)
	}
	wd := cfg.GetAbsPathToRoot()
	if !filepath.IsAbs(filePath) {
		filePath = filepath.Join(wd, filePath)
	}
	trimTS := !explicit && !strings.HasSuffix(importPath, "/")
	if trimTS {
		importPath += ".ts"
	}
	relPath, err := filepath.Rel(filepath.Dir(filePath), filepath.Join(wd, importPath))
	if err != nil {
		return "", err
	}
	if trimTS {
		relPath = strings.TrimSuffix(relPath, ".ts")
	}
	relPath = filepath.ToSlash(relPath)
	if !strings.HasPrefix(relPath, "..") {
		relPath = "./" + relPath
	}
	return relPath, nil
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
