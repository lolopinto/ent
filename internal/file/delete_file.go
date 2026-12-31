package file

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
)

// RemoveIfGenerated only prunes regular files bearing Ent's generated header.
// A file in a generated directory can also be user-owned.
func RemoveIfGenerated(cfg Config, name string) error {
	info, err := os.Lstat(name)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return nil
	}
	b, err := os.ReadFile(name)
	if err != nil {
		return err
	}
	header, _, closed := bytes.Cut(b, []byte("*/"))
	if bytes.HasPrefix(b, []byte("// "+generatedSig)) ||
		(closed && bytes.HasPrefix(b, []byte("/**")) && bytes.Contains(header, []byte("\n * "+generatedSig))) {
		return RemoveGeneratedFile(cfg, name)
	}
	return nil
}

// RemoveGeneratedFile applies the same dry-run and override rules as writeFile.
// A missing output is fine, but other errors can leave a broken import behind.
func RemoveGeneratedFile(cfg Config, name string) error {
	if cfg.DummyWrite() {
		return nil
	}
	rel, err := filepath.Rel(cfg.GetAbsPathToRoot(), name)
	if err != nil {
		return err
	}
	if cfg.GetUserOverridenFiles()[rel] {
		fmt.Printf("Skipping overridden file %s. Check it for obsolete imports.\n", rel)
		return nil
	}
	if err := os.Remove(name); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func GetDeleteFileFunction(cfg Config, fileName string) func() error {
	return func() error {
		debug := cfg.DebugFilesMode()
		if debug {
			fmt.Printf("deleting file %s \n", fileName)
		}
		fi, err := os.Stat(fileName)
		if err == nil && fi.IsDir() {
			if err := os.RemoveAll(fileName); err != nil {
				if debug {
					fmt.Printf("error %v deleting directory %s", err, fileName)
				}
			}
			return nil
		}
		if err := os.Remove(fileName); err != nil {
			if debug {
				fmt.Printf("error %v deleting file %s", err, fileName)
			}
		}
		return nil
	}
}

// BackupRemovedFile preserves custom code outside the TypeScript compilation.
func BackupRemovedFile(name string) error {
	if _, err := os.Lstat(name); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	// Write-once files may contain user code. Keep the file next
	// to its original path but outside the TypeScript compilation.
	backup, err := os.CreateTemp(filepath.Dir(name), filepath.Base(name)+".*.bak")
	if err != nil {
		return err
	}
	if err := backup.Close(); err != nil {
		os.Remove(backup.Name())
		return err
	}
	if err := os.Rename(name, backup.Name()); err != nil {
		os.Remove(backup.Name())
		return err
	}
	fmt.Printf("Saved obsolete file %s as %s\n", name, backup.Name())
	return nil
}
