package file

import (
	"fmt"
	"os"
	"path/filepath"
)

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
