package cmd

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/file"
)

type projectFiles map[string][sha256.Size]byte

type deletionStage struct {
	root              string
	cfg               *codegen.Config
	before, validated projectFiles
	keep              bool
}

func (s *deletionStage) cleanup() {
	if !s.keep {
		os.RemoveAll(s.cfg.GetAbsPathToRoot())
	}
}

// Keep relative workspace references working when possible. A container may
// mount the project without granting write access to its parent.
func (d *schemaDeletion) stage() (*deletionStage, error) {
	root := d.cfg.GetAbsPathToRoot()
	dir, err := os.MkdirTemp(filepath.Dir(root), ".ent-delete-*")
	if err != nil {
		dir, err = os.MkdirTemp("", "ent-delete-*")
		if err != nil {
			return nil, err
		}
	}
	// tsc lists canonical absolute paths on systems with symlinked temp directories.
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		dir = resolved
	}
	s := &deletionStage{root: root, cfg: d.cfg.ForStaging(dir)}
	if err := s.prepare(d); err != nil {
		s.cleanup()
		return nil, err
	}
	return s, nil
}

// Inventory the same inputs when copying and immediately before migration.
// Dependencies stay installed in place. Never write through a source symlink.
func snapshotProject(root, copyTo string) (projectFiles, error) {
	files := projectFiles{}
	err := fs.WalkDir(os.DirFS(root), ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == "." {
			return nil
		}
		rel := filepath.FromSlash(path)
		from := filepath.Join(root, rel)
		to := filepath.Join(copyTo, rel)
		switch path {
		case ".git", "dist", "coverage", ".venv", ".ruff_cache", ".cache":
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil // .git is a file in linked worktrees
		}
		if entry.Name() == "node_modules" {
			if copyTo != "" {
				if err := os.Symlink(from, to); err != nil {
					return err
				}
			}
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if entry.IsDir() {
			if entry.Name() == "__pycache__" {
				return fs.SkipDir
			}
			if copyTo != "" {
				return os.Mkdir(to, 0755)
			}
			return nil
		}
		// SQLite may have a live journal or WAL even during a read-only preview.
		base := strings.TrimSuffix(strings.TrimSuffix(strings.TrimSuffix(rel, "-wal"), "-shm"), "-journal")
		switch filepath.Ext(base) {
		case ".db", ".sqlite", ".sqlite3", ".tsbuildinfo":
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("cannot stage non-regular project file %s", rel)
		}
		b, err := os.ReadFile(from)
		if err != nil {
			return err
		}
		files[rel] = sha256.Sum256(b)
		if copyTo != "" {
			return os.WriteFile(to, b, info.Mode().Perm())
		}
		return nil
	})
	return files, err
}

func (s *deletionStage) prepare(d *schemaDeletion) error {
	dir := s.cfg.GetAbsPathToRoot()
	var err error
	s.before, err = snapshotProject(s.root, dir)
	if err != nil {
		return err
	}
	if err := d.migration.StageMetadata(s.cfg); err != nil {
		return err
	}
	for _, name := range d.editable {
		rel, err := filepath.Rel(s.root, name)
		if err != nil {
			return err
		}
		if err := os.Remove(filepath.Join(dir, rel)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	// Bootstrap the new exports from the intended graph. Only the resulting
	// tree can tell us which imports and custom GraphQL definitions survive.
	if err := regenerate(codegen.NewFullProcessor(s.cfg, d.after)); err != nil {
		return err
	}
	actual, err := parseSchemaFromConfig(s.cfg)
	if err != nil {
		return fmt.Errorf("loading surviving schemas without %s: %w", filepath.Base(d.editable[0]), err)
	}
	if err := codegen.CheckSchemaSnapshot(s.cfg, actual); err != nil {
		return fmt.Errorf("surviving schemas differ from the deletion plan: %w", err)
	}
	if err := s.typecheck(); err != nil {
		return err
	}
	// Custom GraphQL stores absolute filenames as both JSON keys and values.
	// Persist the live paths so the next incremental build sees the same classes.
	if err := relocateCustomSchema(s.cfg.GetPathToCustomSchemaFile(), dir, s.root); err != nil {
		return err
	}
	s.validated, err = snapshotProject(dir, "")
	return err
}

func relocateCustomSchema(path, from, to string) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	prefix := func(root string) []byte {
		quoted, _ := json.Marshal(root + string(os.PathSeparator))
		return quoted[:len(quoted)-1]
	}
	return os.WriteFile(path, bytes.ReplaceAll(b, prefix(from), prefix(to)), 0666)
}

func (s *deletionStage) typecheck() error {
	root := s.cfg.GetAbsPathToRoot()
	// Force a fresh check even if the regular build uses noCheck or incremental
	// compilation. A successful solution build with no source files isn't proof.
	cmd := exec.Command(filepath.Join(root, "node_modules", ".bin", "tsc"),
		"--project", "tsconfig.json", "--noEmit", "--noCheck", "false", "--listFiles",
		"--incremental", "--tsBuildInfoFile", ".ent/delete.tsbuildinfo")
	cmd.Dir = root
	out, err := cmd.CombinedOutput()
	compiled := make(map[string]bool)
	stagedSrc := filepath.Join(root, "src") + string(os.PathSeparator)
	liveSrc := filepath.Join(s.root, "src") + string(os.PathSeparator)
	var diagnostics []string
	for line := range strings.Lines(string(out)) {
		name := filepath.Clean(strings.TrimSpace(line))
		if !filepath.IsAbs(name) {
			diagnostics = append(diagnostics, line)
			continue
		}
		if strings.HasPrefix(name, liveSrc) {
			return fmt.Errorf("staged typecheck resolved %s from the original project", name)
		}
		if strings.HasPrefix(name, stagedSrc) {
			compiled[name] = true
		}
	}
	if err != nil {
		return fmt.Errorf("typechecking staged project with node_modules/.bin/tsc: %w\n%s", err, strings.Join(diagnostics, ""))
	}
	if len(compiled) == 0 {
		return fmt.Errorf("tsconfig.json did not check any files under src. Use a project config that includes the application and generated sources")
	}
	schemas, err := os.ReadDir(s.cfg.GetRootPathToConfigs())
	if err != nil {
		return err
	}
	for _, entry := range schemas {
		name := entry.Name()
		if strings.HasSuffix(name, ".ts") && !strings.HasPrefix(name, ".") &&
			!compiled[filepath.Join(s.cfg.GetRootPathToConfigs(), name)] {
			return fmt.Errorf("tsconfig.json did not check src/schema/%s", name)
		}
	}
	return nil
}

func (s *deletionStage) verify() error {
	for root, want := range map[string]projectFiles{s.root: s.before, s.cfg.GetAbsPathToRoot(): s.validated} {
		got, err := snapshotProject(root, "")
		if err != nil {
			return err
		}
		if !maps.Equal(want, got) {
			return fmt.Errorf("project files changed during deletion preview, please retry")
		}
	}
	return nil
}

// Publish only generator-owned files, never arbitrary changes made by user
// scripts or formatters in the copy. Keep the old snapshot until the end.
func (s *deletionStage) publish(d *schemaDeletion) error {
	dir := s.cfg.GetAbsPathToRoot()
	for _, name := range d.editable {
		if err := s.checkDestination(name); err != nil {
			return err
		}
		if err := file.BackupRemovedFile(name); err != nil {
			return err
		}
	}
	for rel := range s.before {
		if _, ok := s.validated[rel]; ok {
			continue
		}
		if strings.HasPrefix(filepath.ToSlash(rel), "src/ent/generated/") ||
			strings.HasPrefix(filepath.ToSlash(rel), "src/graphql/generated/") {
			dst := filepath.Join(s.root, rel)
			if err := s.checkDestination(dst); err != nil {
				return err
			}
			if err := file.RemoveIfGenerated(d.cfg, dst); err != nil {
				return err
			}
		}
	}
	outputs := append(s.cfg.GetChangedTSFiles(),
		filepath.Join(dir, "src/graphql/generated/schema.gql"),
		filepath.Join(dir, "src/schema/schema.py"),
		s.cfg.GetPathToCustomSchemaFile(), s.cfg.GetPathToSchemaFile())
	for _, name := range outputs {
		rel, err := filepath.Rel(dir, name)
		if err != nil || !filepath.IsLocal(rel) {
			return fmt.Errorf("invalid staged output %s", name)
		}
		b, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		if s.validated[rel] != sha256.Sum256(b) {
			return fmt.Errorf("staged file changed during migration: %s", name)
		}
		if s.before[rel] == s.validated[rel] {
			continue
		}
		dst := filepath.Join(s.root, rel)
		if err := s.checkDestination(dst); err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
			return err
		}
		if err := os.WriteFile(dst, b, 0666); err != nil {
			return err
		}
	}
	return nil
}

// Migration may take time. Do not overwrite a concurrent edit or a newly
// created file even though all inputs matched immediately before applying.
func (s *deletionStage) checkDestination(path string) error {
	rel, err := filepath.Rel(s.root, path)
	if err != nil {
		return err
	}
	want, exists := s.before[rel]
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) && !exists {
		return nil
	}
	if err != nil {
		return err
	}
	if !exists || sha256.Sum256(b) != want {
		return fmt.Errorf("file changed during migration: %s", path)
	}
	return nil
}
