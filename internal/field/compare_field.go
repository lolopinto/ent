package field

import (
	"fmt"
	"regexp"

	"github.com/lolopinto/ent/internal/edge"
	"github.com/lolopinto/ent/internal/enttype"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/change"
	"github.com/lolopinto/ent/internal/schema/input"
)

func CompareNonEntField(existing, field *NonEntField) []change.Change {
	var ret []change.Change
	if !NonEntFieldEqual(existing, field) {
		ret = append(ret, change.Change{
			Change: change.ModifyField,
		})
	}
	return ret
}

func NonEntFieldsEqual(existing, fields []*NonEntField) bool {
	if len(existing) != len(fields) {
		return false
	}
	for i := range existing {
		if !NonEntFieldEqual(existing[i], fields[i]) {
			return false
		}
	}
	return true
}

func NonEntFieldEqual(existing, field *NonEntField) bool {
	return existing.GetFieldName() == field.GetFieldName() &&
		existing.graphqlName == field.graphqlName &&
		compareType(existing.GetGraphQLFieldType(), field.GetGraphQLFieldType()) &&
		existing.nullable == field.nullable &&
		existing.optional == field.optional &&
		existing.Flag == field.Flag &&
		existing.NodeType == field.NodeType
}

func compareType(t1, t2 enttype.TSType) bool {
	ret := change.CompareNilVals(t1 == nil, t2 == nil)
	if ret != nil {
		return *ret
	}
	// does the minimum to compare types
	return t1.GetDBType() == t2.GetDBType() &&
		t1.GetGraphQLType() == t2.GetGraphQLType() &&
		t1.GetTSType() == t2.GetTSType()
}

func compareDefaultValue(existing, field *Field) bool {
	ret := change.CompareNilVals(existing.defaultValue == nil, field.defaultValue == nil)
	if ret != nil {
		return *ret
	}

	return *existing.defaultValue == *field.defaultValue
}

func FieldEqual(existing, field *Field) bool {
	return existing.FieldName == field.FieldName &&
		compareType(existing.fieldType, field.fieldType) &&
		compareType(existing.graphqlFieldType, field.graphqlFieldType) &&
		existing.dbColumn == field.dbColumn &&
		existing.dbOnly == field.dbOnly &&
		existing.immutable == field.immutable &&
		existing.hideFromGraphQL == field.hideFromGraphQL &&
		existing.private == field.private &&
		input.PolymorphicOptionsEqual(existing.polymorphic, field.polymorphic) &&
		existing.nullable == field.nullable &&
		existing.graphqlNullable == field.graphqlNullable &&
		compareDefaultValue(existing, field) &&
		existing.unique == field.unique &&
		foreignKeyInfoEqual(existing.fkey, field.fkey) &&
		base.FieldEdgeInfoEqual(existing.fieldEdge, field.fieldEdge) &&
		existing.index == field.index &&
		existing.dbName == field.dbName &&
		existing.dbTypeOverride == field.dbTypeOverride &&
		existing.dbExtension == field.dbExtension &&
		existing.graphQLName == field.graphQLName &&
		existing.exposeToActionsByDefault == field.exposeToActionsByDefault &&
		existing.disableBuilderType == field.disableBuilderType &&
		existing.derivedWhenEmbedded == field.derivedWhenEmbedded &&
		existing.singleFieldPrimaryKey == field.singleFieldPrimaryKey &&
		edge.AssocEdgeEqual(existing.inverseEdge, field.inverseEdge) &&
		existing.disableUserEditable == field.disableUserEditable &&
		existing.disableUserGraphQLEditable == field.disableUserGraphQLEditable &&
		existing.hasDefaultValueOnCreate == field.hasDefaultValueOnCreate &&
		existing.hasDefaultValueOnEdit == field.hasDefaultValueOnEdit &&
		existing.defaultToViewerOnCreate == field.defaultToViewerOnCreate &&
		existing.hasFieldPrivacy == field.hasFieldPrivacy &&
		existing.forceRequiredInAction == field.forceRequiredInAction &&
		existing.forceOptionalInAction == field.forceOptionalInAction &&
		existing.patternName == field.patternName &&
		input.UserConvertTypeEqual(existing.userConvert, field.userConvert)
}

func FieldsEqual(fields1, fields2 []*Field) bool {
	if len(fields1) != len(fields2) {
		return false
	}
	for i := range fields1 {
		if !FieldEqual(fields1[i], fields2[i]) {
			return false
		}
	}
	return true
}

func foreignKeyInfoEqual(existing, fkey *ForeignKeyInfo) bool {
	ret := change.CompareNilVals(existing == nil, fkey == nil)
	if ret != nil {
		return *ret
	}
	return existing.Schema == fkey.Schema &&
		existing.Field == fkey.Field &&
		existing.Name == fkey.Name &&
		existing.DisableIndex == fkey.DisableIndex &&
		existing.OnDelete == fkey.OnDelete
}

// Extension helpers can add one quoted schema to an existing type. Keep
// rejecting changes to the type, its modifiers, or an existing qualifier.
var qualifiedExtensionType = regexp.MustCompile(`^"(?:[^"]|"")+"\.(\w+(?:\([^()]*\))?(?:\[\])*)$`)

func addsExtensionSchema(old, next *Field) bool {
	if old.dbExtension == "" || old.dbExtension != next.dbExtension {
		return false
	}
	match := qualifiedExtensionType.FindStringSubmatch(next.dbTypeOverride)
	return match != nil && match[1] == old.dbTypeOverride
}

// ExtensionTypeQualification records a metadata-only change to generated
// column declarations when the installed type already has this schema.
type ExtensionTypeQualification struct {
	Column, Before, After string
}

func compareFieldMap(m1, m2 map[string]*Field) ([]change.Change, error) {
	var ret []change.Change

	// db col to old name
	removedStorageKeys := make(map[string]string)
	removals := make(map[string]bool)

	for k, f1 := range m1 {
		f2, ok := m2[k]
		// in 1st but not 2nd, dropped
		if !ok {
			// keep track of removals and mapping of storage key to old name
			removedStorageKeys[f1.GetDbColName()] = k
			removals[k] = true

		} else {
			if !FieldEqual(f1, f2) {
				mod := change.Change{Change: change.ModifyField, Name: k}
				if f1.GetDbTypeForField() != f2.GetDbTypeForField() {
					if !addsExtensionSchema(f1, f2) {
						return nil, fmt.Errorf("changing the database type of a field isn't currently supported. you should drop field %s and add it back if you really want to do that", f1.FieldName)
					}
					mod.ExtraInfo = ExtensionTypeQualification{
						Column: f2.GetDbColName(), Before: f1.dbTypeOverride, After: f2.dbTypeOverride,
					}
				}
				ret = append(ret, mod)
			}
		}
	}

	for k, f2 := range m2 {
		_, ok := m1[k]
		// in 2nd but not first, added
		if !ok {

			oldName := removedStorageKeys[f2.GetDbColName()]
			if oldName != "" {
				// not actually removing a field but renaming, remove from removals
				delete(removals, oldName)

				// we just changed names e.g. creator_id -> creatorId
				// since storage_key remained the same
				ret = append(ret, change.Change{
					Change: change.ModifyField,
					Name:   k,
				})
			} else {
				ret = append(ret, change.Change{
					Change: change.AddField,
					Name:   k,
				})
			}
		}
	}

	// add removals to front of list of returned changes
	var temp []change.Change
	for k := range removals {
		temp = append(temp, change.Change{
			Change: change.RemoveField,
			Name:   k,
		})
	}

	return append(temp, ret...), nil
}

func CompareFieldInfo(f1, f2 *FieldInfo) ([]change.Change, error) {
	if f1 == nil {
		f1 = &FieldInfo{}
	}
	if f2 == nil {
		f2 = &FieldInfo{}
	}
	return compareFieldMap(f1.fieldMap, f2.fieldMap)
}
