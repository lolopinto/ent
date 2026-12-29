package tsimport

import (
	"os"
	"path"
	"path/filepath"
	"strings"
)

func getImportPath(cfg Config, filePath, importPath string) (string, error) {
	wd := cfg.GetAbsPathToRoot()
	dir := filepath.Dir(filePath)
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(wd, dir)
	}
	if strings.HasPrefix(importPath, "./") || strings.HasPrefix(importPath, "../") || importPath == "." || importPath == ".." {
		return runtimePath(dir, importPath), nil
	}
	if filePath == "" {
		return importPath, nil
	}

	// Custom GraphQL metadata may supply an absolute path. Only rewrite
	// files inside this application's source tree.
	if filepath.IsAbs(importPath) {
		local, ok := sourceRelativePath(filepath.Join(wd, "src"), importPath)
		if !ok {
			return importPath, nil
		}
		trailingSlash := strings.HasSuffix(filepath.ToSlash(importPath), "/")
		importPath = "src/" + filepath.ToSlash(local)
		if trailingSlash {
			importPath += "/"
		}
	} else if strings.HasPrefix(importPath, "#src/") {
		importPath = strings.TrimPrefix(importPath, "#")
	} else if !strings.HasPrefix(importPath, "src/") {
		return importPath, nil
	}
	target := filepath.Join(wd, runtimePath(wd, importPath))
	rel, err := filepath.Rel(dir, target)
	if err != nil {
		return "", err
	}
	rel = filepath.ToSlash(rel)
	if !strings.HasPrefix(rel, "../") {
		rel = "./" + rel
	}
	return rel, nil
}

func sourceRelativePath(src, target string) (string, bool) {
	if rel, err := filepath.Rel(src, target); err == nil && filepath.IsLocal(rel) {
		return rel, true
	}
	// The CLI and the application can see different spellings of a symlinked
	// project root. Resolve the parent only: the extensionless target itself
	// often doesn't exist (e.g. slug refers to slug.ts).
	realSrc, err := filepath.EvalSymlinks(src)
	if err != nil {
		return "", false
	}
	target = filepath.Clean(target)
	dir, err := filepath.EvalSymlinks(filepath.Dir(target))
	if err != nil {
		return "", false
	}
	rel, err := filepath.Rel(realSrc, filepath.Join(dir, filepath.Base(target)))
	return rel, err == nil && filepath.IsLocal(rel)
}

// A trailing slash identifies a barrel. Other local specifiers are file
// stems, which may contain dots (e.g. "custom.edge" or "ent.config").
func runtimePath(base, spec string) string {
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
	// Configured imports can name a directory without a trailing slash.
	// Prefer user.ts over user/index.ts. A directory containing only actions
	// also exists while the generator is still writing user.ts.
	stem := filepath.Join(base, spec)
	if info, err := os.Stat(stem); err == nil && info.IsDir() &&
		!hasModuleFile(stem) && hasModuleFile(filepath.Join(stem, "index")) {
		return spec + "/index.js"
	}
	return spec + ".js"
}

func hasModuleFile(stem string) bool {
	for _, ext := range []string{".ts", ".tsx", ".js"} {
		if info, err := os.Stat(stem + ext); err == nil && !info.IsDir() {
			return true
		}
	}
	return false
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
