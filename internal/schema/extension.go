package schema

import (
	"fmt"
	"strings"

	entconfig "github.com/lolopinto/ent/ent/config"
	"github.com/lolopinto/ent/internal/field"
	"github.com/lolopinto/ent/internal/schema/input"
)

// ExtensionReference identifies an extension-owned type or operator class.
// Method is empty for types. Keep modifiers out of catalog name lookups.
type ExtensionReference struct {
	Extension    *input.DBExtension
	Name, Method string
	suffix       string
}

func newExtensionReference(ext *input.DBExtension, value, method string) *ExtensionReference {
	name, suffix := value, ""
	if i := strings.IndexAny(value, "(["); i >= 0 {
		name, suffix = value[:i], value[i:]
	}
	return &ExtensionReference{ext, strings.ToLower(name), method, suffix}
}

func (ref ExtensionReference) QualifiedName() string {
	return `"` + strings.ReplaceAll(ref.Extension.InstallSchema, `"`, `""`) + `".` + ref.Name + ref.suffix
}

func (s *Schema) ExtensionType(f *field.Field) *ExtensionReference {
	return s.extensionTypes[f]
}

// LoaderExtensions supplies equality metadata for primary and unique keys.
// PostgreSQL owns array equality even for extension element types.
func (s *Schema) LoaderExtensions(node *NodeData) map[string]string {
	columns := make(map[string]string)
	add := func(f *field.Field) {
		if ref := s.ExtensionType(f); ref != nil && !strings.HasSuffix(ref.suffix, "[]") {
			columns[f.GetDbColName()] = ref.Extension.Name
		}
	}
	// processConstraints includes field-level uniqueness and normalizes columns
	// to storage names. Index definitions still reference schema field names.
	for _, constraint := range node.Constraints {
		if constraint.Type == input.PrimaryKeyConstraint || constraint.Type == input.UniqueConstraint {
			for _, col := range constraint.Columns {
				add(node.FieldInfo.GetFieldByColName(col))
			}
		}
	}
	for _, index := range node.Indices {
		if index.Unique {
			for _, name := range index.Columns {
				add(node.FieldInfo.GetFieldByName(name))
			}
		}
	}
	return columns
}

func (s *Schema) OperatorClass(index *input.Index, column string) *ExtensionReference {
	return s.operatorClasses[index][column]
}

func (s *Schema) resolveExtension(name string, needsSchema bool, context string) (*input.DBExtension, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, fmt.Errorf("db extension for %s cannot be empty", context)
	}
	ext := s.DBExtension(name)
	if ext == nil {
		return nil, fmt.Errorf("%s requires db extension %s to be declared in ent.config.ts", context, name)
	}
	if needsSchema && ext.InstallSchema == "" {
		return nil, fmt.Errorf("%s requires installSchema for db extension %s", context, name)
	}
	if entconfig.IsSQLiteDialect() {
		return nil, fmt.Errorf("%s requires postgres db extension %s and is only supported on postgres", context, name)
	}
	return ext, nil
}
