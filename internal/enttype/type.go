package enttype

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/lolopinto/ent/ent/config"

	"github.com/lolopinto/ent/internal/names"
	"github.com/lolopinto/ent/internal/tsimport"
)

type stringType struct {
}

func (t *stringType) GetDBType() string {
	return "sa.Text()"
}

func (t *stringType) GetImportType() Import {
	return &StringImport{}
}

type StringType struct {
	stringType
}

func (t *StringType) GetGraphQLType() string {
	return "String!"
}

func (t *StringType) GetTSType() string {
	return "string"
}

func (t *StringType) GetNullableType() TSType {
	return &NullableStringType{}
}

func (t *StringType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLString"),
	}
}

type EmailType struct {
	StringType
}

func (t *EmailType) GetImportType() Import {
	return &EmailImport{}
}

func (t *EmailType) GetNullableType() TSType {
	return &NullableEmailType{}
}

type PhoneType struct {
	StringType
}

func (t *PhoneType) GetImportType() Import {
	return &PhoneImport{}
}

func (t *PhoneType) GetNullableType() TSType {
	return &NullablePhoneType{}
}

type PasswordType struct {
	StringType
}

func (t *PasswordType) GetImportType() Import {
	return &PasswordImport{}
}

func (t *PasswordType) GetNullableType() TSType {
	return &NullablePasswordType{}
}

type NullableStringType struct {
	stringType
}

func (t *NullableStringType) GetGraphQLType() string {
	return "String"
}

func (t *NullableStringType) GetTSType() string {
	return "string | null"
}

func (t *NullableStringType) GetNonNullableType() TSType {
	return &StringType{}
}

func (t *NullableStringType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLImportPath("GraphQLString"),
	}
}

type NullableEmailType struct {
	NullableStringType
}

func (t *NullableEmailType) GetImportType() Import {
	return &EmailImport{}
}

func (t *NullableEmailType) GetNonNullableType() TSType {
	return &EmailType{}
}

type NullablePhoneType struct {
	NullableStringType
}

func (t *NullablePhoneType) GetImportType() Import {
	return &PhoneImport{}
}

func (t *NullablePhoneType) GetNonNullableType() TSType {
	return &PhoneType{}
}

type NullablePasswordType struct {
	NullableStringType
}

func (t *NullablePasswordType) GetImportType() Import {
	return &PasswordImport{}
}

func (t *NullablePasswordType) GetNonNullableType() TSType {
	return &PasswordType{}
}

type boolType struct{}

func (t *boolType) GetDBType() string {
	return "sa.Boolean()"
}

func (t *boolType) GetImportType() Import {
	return &BoolImport{}
}

func getSqliteImportMap(imps ...*tsimport.ImportPath) ConvertDataTypeRet {
	return map[config.Dialect][]*tsimport.ImportPath{
		config.SQLite: imps,
	}
}

func getAllDialectsImportMap(imps ...*tsimport.ImportPath) ConvertDataTypeRet {
	return map[config.Dialect][]*tsimport.ImportPath{
		config.SQLite:   imps,
		config.Postgres: imps,
	}
}

func (t *boolType) Convert(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertBool"))
}

func (t *boolType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertBoolList"))
}

func (t *boolType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableBoolList"))
}

type BoolType struct {
	boolType
}

func (t *BoolType) GetGraphQLType() string {
	return "Boolean!"
}

func (t *BoolType) GetTSType() string {
	return "boolean"
}

func (t *BoolType) GetNullableType() TSType {
	return &NullableBoolType{}
}

func (t *BoolType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLBoolean"),
	}
}

type NullableBoolType struct {
	boolType
}

func (t *NullableBoolType) GetGraphQLType() string {
	return "Boolean"
}

func (t *NullableBoolType) GetTSType() string {
	return "boolean | null"
}

func (t *NullableBoolType) GetNonNullableType() TSType {
	return &BoolType{}
}

func (t *NullableBoolType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLImportPath("GraphQLBoolean"),
	}
}

func (t *NullableBoolType) Convert(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableBool"))
}

type idType struct{}

func (t *idType) IsIDType() bool {
	return true
}

func (t *idType) GetDBType() string {
	if config.IsSQLiteDialect() {
		// SQLite doesn't support UUID so do the translation here
		return "sa.Text()"
	}
	return "postgresql.UUID()"
}

func (t *idType) GetTsTypeImports() []*tsimport.ImportPath {
	// so that we "useImport ID" in the generation
	return []*tsimport.ImportPath{
		tsimport.NewEntImportPath("ID"),
	}
}

func (t *idType) GetImportType() Import {
	return &UUIDImport{}
}

// UUIDType
type IDType struct {
	idType
	// uuid types that are not backed by id fields in the db shouldn't be base64 encoded
	DisableBase64Encode bool
}

func (t *IDType) GetGraphQLType() string {
	return "ID!"
}

func (t *IDType) GetTSType() string {
	return "ID"
}

func (t *IDType) GetNullableType() TSType {
	return &NullableIDType{}
}

func (t *IDType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLID"),
	}
}

func (t *IDType) CustomGQLRender(cfg Config, v string) string {
	if !cfg.Base64EncodeIDs() || t.DisableBase64Encode {
		return v
	}

	return fmt.Sprintf("mustDecodeIDFromGQLID(%s.toString())", v)
}

func (t *IDType) ArgImports(cfg Config) []*tsimport.ImportPath {
	if !cfg.Base64EncodeIDs() || t.DisableBase64Encode {
		return []*tsimport.ImportPath{}
	}
	return []*tsimport.ImportPath{
		tsimport.NewEntGraphQLImportPath("mustDecodeIDFromGQLID"),
	}
}

type NullableIDType struct {
	idType
	DisableBase64Encode bool
}

func (t *NullableIDType) GetGraphQLType() string {
	return "ID"
}

func (t *NullableIDType) GetTSType() string {
	return "ID | null"
}

func (t *NullableIDType) GetNonNullableType() TSType {
	return &IDType{}
}

func (t *NullableIDType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLImportPath("GraphQLID"),
	}
}

func (t *NullableIDType) CustomGQLRender(cfg Config, v string) string {
	if !cfg.Base64EncodeIDs() || t.DisableBase64Encode {
		return v
	}

	// account for null and undefined and keeping null as null
	return fmt.Sprintf("mustDecodeNullableIDFromGQLID(%s?.toString() ?? %s)", v, v)
}

func (t *NullableIDType) ArgImports(cfg Config) []*tsimport.ImportPath {
	if !cfg.Base64EncodeIDs() || t.DisableBase64Encode {
		return []*tsimport.ImportPath{}
	}

	return []*tsimport.ImportPath{
		tsimport.NewEntGraphQLImportPath("mustDecodeNullableIDFromGQLID"),
	}
}

type numberType struct {
}

func (n *numberType) GetRelativeMathInfo() *RelativeMathInfo {
	return &RelativeMathInfo{
		Import: tsimport.NewEntActionImportPath("RelativeNumberValue"),
		Type:   "RelativeNumberValue<number>",
	}
}

type intType struct {
	numberType
}

func (t *intType) GetDBType() string {
	return "sa.Integer()"
}

func (t *intType) GetImportType() Import {
	return &IntImport{}
}

type IntegerType struct {
	intType
}

func (t *IntegerType) GetGraphQLType() string {
	return "Int!"
}

func (t *IntegerType) GetTSType() string {
	return "number"
}

func (t *IntegerType) GetNullableType() TSType {
	return &NullableIntegerType{}
}

func (t *IntegerType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLInt"),
	}
}

type BigIntegerType struct {
	IntegerType
}

func (t *BigIntegerType) GetNullableType() TSType {
	return &NullableBigIntegerType{}
}

func (t *BigIntegerType) GetGraphQLType() string {
	return "String!"
}

func (t *BigIntegerType) GetDBType() string {
	return "sa.BigInteger()"
}

func (t *BigIntegerType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLString"),
	}
}

func (t *BigIntegerType) Convert(s SchemaType) ConvertDataTypeRet {
	return getAllDialectsImportMap(&tsimport.ImportPath{
		Import: "BigInt",
	})
}

func (t *BigIntegerType) GetTSType() string {
	return "BigInt"
}

func (t *BigIntegerType) GetImportType() Import {
	return &BigIntImport{}
}

func (t *BigIntegerType) GetRelativeMathInfo() *RelativeMathInfo {
	return &RelativeMathInfo{
		Import: tsimport.NewEntActionImportPath("RelativeNumberValue"),
		Type:   "RelativeNumberValue<BigInt>",
	}
}

type NullableIntegerType struct {
	intType
}

func (t *NullableIntegerType) GetGraphQLType() string {
	return "Int"
}

func (t *NullableIntegerType) GetTSType() string {
	return "number | null"
}

func (t *NullableIntegerType) GetNonNullableType() TSType {
	return &IntegerType{}
}

func (t *NullableIntegerType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLImportPath("GraphQLInt"),
	}
}

// what's the best graphql representation?
// for now we'll use strings but there's a few graphql representations
// on the Internet
type NullableBigIntegerType struct {
	NullableIntegerType
}

func (t *NullableBigIntegerType) GetNonNullableType() TSType {
	return &BigIntegerType{}
}

func (t *NullableBigIntegerType) GetGraphQLType() string {
	return "String"
}

func (t *NullableBigIntegerType) Convert(s SchemaType) ConvertDataTypeRet {
	return getAllDialectsImportMap(&tsimport.ImportPath{
		Import: "BigInt",
	})
}

func (t *NullableBigIntegerType) GetTSType() string {
	return "BigInt | null"
}

func (t *NullableBigIntegerType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLImportPath("GraphQLString"),
	}
}

func (t *NullableBigIntegerType) GetImportType() Import {
	return &BigIntImport{}
}

func (t *NullableBigIntegerType) GetDBType() string {
	return "sa.BigInteger()"
}

func (t *NullableBigIntegerType) GetRelativeMathInfo() *RelativeMathInfo {
	return &RelativeMathInfo{
		Import: tsimport.NewEntActionImportPath("RelativeNumberValue"),
		Type:   "RelativeNumberValue<BigInt>",
	}
}

type floatType struct {
	numberType
}

func (t *floatType) GetDBType() string {
	return "sa.Float()"
}

func (t *floatType) GetImportType() Import {
	return &FloatImport{}
}

type FloatType struct {
	floatType
}

func (t *FloatType) GetGraphQLType() string {
	return "Float!"
}

func (t *FloatType) GetTSType() string {
	return "number"
}

func (t *FloatType) GetNullableType() TSType {
	return &NullableFloatType{}
}

func (t *FloatType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLFloat"),
	}
}

type NullableFloatType struct {
	floatType
}

func (t *NullableFloatType) GetGraphQLType() string {
	return "Float"
}

func (t *NullableFloatType) GetTSType() string {
	return "number | null"
}

func (t *NullableFloatType) GetNonNullableType() TSType {
	return &FloatType{}
}

func (t *NullableFloatType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLImportPath("GraphQLFloat"),
	}
}

type timestampType struct{}

func (t *timestampType) GetDBType() string {
	return "sa.TIMESTAMP()"
}

func (t *timestampType) GetImportType() Import {
	return &TimestampImport{}
}

type dateType struct {
	timestampType
}

func (t *dateType) Convert(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertDate"))
}

func (t *dateType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertDateList"))
}

func (t *dateType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableDateList"))
}

func (t *dateType) GetTSType() string {
	return "Date"
}

func (t *dateType) GetImportType() Import {
	return &DateImport{}
}

type TimestampType struct {
	dateType
}

// use the built in graphql type
func (t *TimestampType) GetGraphQLType() string {
	return "Time!"
}

func (t *TimestampType) GetTSType() string {
	return "Date"
}

func (t *TimestampType) JSONDecoder(list bool) string {
	if list {
		return "convertDateList"
	}
	return "convertDate"
}

func (t *TimestampType) GetNullableType() TSType {
	return &NullableTimestampType{}
}

func (t *TimestampType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewEntGraphQLImportPath("GraphQLTime"),
	}
}

func (t *TimestampType) GetImportType() Import {
	return &TimestampImport{}
}

type TimestamptzType struct {
	TimestampType
}

func (t *TimestamptzType) GetDBType() string {
	return "sa.TIMESTAMP(timezone=True)"
}

func (t *TimestamptzType) GetNullableType() TSType {
	return &NullableTimestamptzType{}
}

func (t *TimestamptzType) GetImportType() Import {
	return &TimestamptzImport{}
}

// Calendar dates are ISO strings. They use the ordinary list decoder and
// don't inherit the timestamp conversions to JavaScript Date objects.
type DateType struct{}

func (t *DateType) GetDBType() string {
	return "sa.Date()"
}

func (t *DateType) GetNullableType() TSType {
	return &NullableDateType{}
}

func (t *DateType) GetImportType() Import {
	return &DateImport{}
}

func (t *DateType) GetGraphQLType() string {
	return "Date!"
}

func (t *DateType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewEntGraphQLImportPath("GraphQLDate"),
	}
}

func (t *DateType) GetTSType() string {
	return "string"
}

type NullableTimestampType struct {
	timestampType
}

func (t *NullableTimestampType) GetGraphQLType() string {
	return "Time"
}

func (t *NullableTimestampType) GetTSType() string {
	return "Date | null"
}

func (t *NullableTimestampType) GetNonNullableType() TSType {
	return &TimestampType{}
}

func (t *NullableTimestampType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewEntGraphQLImportPath("GraphQLTime"),
	}
}

func (t *NullableTimestampType) Convert(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableDate"))
}

type NullableTimestamptzType struct {
	NullableTimestampType
}

func (t *NullableTimestamptzType) GetDBType() string {
	return "sa.TIMESTAMP(timezone=True)"
}

func (t *NullableTimestamptzType) GetNonNullableType() TSType {
	return &TimestamptzType{}
}

func (t *NullableTimestamptzType) GetImportType() Import {
	return &TimestamptzImport{}
}

type NullableDateType struct{}

func (t *NullableDateType) GetDBType() string {
	return "sa.Date()"
}

func (t *NullableDateType) GetNonNullableType() TSType {
	return &DateType{}
}

func (t *NullableDateType) GetImportType() Import {
	return &DateImport{}
}

func (t *NullableDateType) GetGraphQLType() string {
	return "Date"
}

func (t *NullableDateType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewEntGraphQLImportPath("GraphQLDate"),
	}
}

func (t *NullableDateType) GetTSType() string {
	return "string | null"
}

type TimeType struct {
	timestampType
}

func (t *TimeType) GetDBType() string {
	return "sa.Time()"
}

func (t *TimeType) GetTSType() string {
	return "string"
}

func (t *TimeType) GetNullableType() TSType {
	return &NullableTimeType{}
}

func (t *TimeType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		// string format for time. or do we want a new scalar time?
		tsimport.NewGQLImportPath("GraphQLString"),
	}
}

func (t *TimeType) GetGraphQLType() string {
	return "String!"
}

func (t *TimeType) GetImportType() Import {
	return &TimeImport{}
}

type TimetzType struct {
	TimeType
}

func (t *TimetzType) GetDBType() string {
	return "sa.Time(timezone=True)"
}

func (t *TimetzType) GetNullableType() TSType {
	return &NullableTimetzType{}
}

func (t *TimetzType) GetImportType() Import {
	return &TimetzImport{}
}

type NullableTimeType struct {
	timestampType
}

func (t *NullableTimeType) GetDBType() string {
	return "sa.Time()"
}

func (t *NullableTimeType) GetTSType() string {
	return "string | null"
}

func (t *NullableTimeType) GetNonNullableType() TSType {
	return &TimeType{}
}

func (t *NullableTimeType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		// string format for time. or do we want a new scalar time?
		tsimport.NewGQLImportPath("GraphQLString"),
	}
}

func (t *NullableTimeType) GetGraphQLType() string {
	return "String"
}

func (t *NullableTimeType) GetImportType() Import {
	return &TimeImport{}
}

type NullableTimetzType struct {
	NullableTimeType
}

func (t *NullableTimetzType) GetDBType() string {
	return "sa.Time(timezone=True)"
}

func (t *NullableTimetzType) GetNonNullableType() TSType {
	return &TimetzType{}
}

func (t *NullableTimetzType) GetImportType() Import {
	return &TimetzImport{}
}

// public for tests
type CommonObjectType struct {
	TSType         string
	GraphQLType    string
	ActionName     string
	ExcludedFields []string
}

func (t *CommonObjectType) GetDBType() string {
	if config.IsSQLiteDialect() {
		return "sa.Text()"
	}
	return "postgresql.JSONB"
}

func (t *CommonObjectType) GetActionFieldsInfo() *ActionFieldsInfo {
	return &ActionFieldsInfo{
		ActionName:     t.ActionName,
		ExcludedFields: t.ExcludedFields,
	}
}

func (t *CommonObjectType) GetCustomTypeInfo() *CustomTypeInfo {
	return &CustomTypeInfo{
		TSInterface:      t.TSType,
		GraphQLInterface: t.GraphQLType,
		Type:             CustomInterface,
	}
}

type ObjectType struct {
	CommonObjectType
}

func (t *ObjectType) GetGraphQLType() string {
	return fmt.Sprintf("%s!", t.GraphQLType)
}

func (t *ObjectType) GetTSType() string {
	return t.TSType
}

func (t *ObjectType) GetNullableType() TSType {
	return &NullableObjectType{}
}

func (t *ObjectType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		{
			Import: t.GraphQLType,
		},
	}
}

type NullableObjectType struct {
	CommonObjectType
}

func (t *NullableObjectType) GetGraphQLType() string {
	return t.GraphQLType
}

func (t *NullableObjectType) GetTSType() string {
	return fmt.Sprintf("%s | null", t.TSType)
}

func (t *NullableObjectType) GetNullableType() TSType {
	return &ObjectType{}
}

func (t *NullableObjectType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		{
			Import: t.GraphQLType,
		},
	}
}

type ListWrapperType struct {
	Type TSType
	// doesn't care if content is nullable. that's handled by Type passed...
	Nullable bool
}

func (t *ListWrapperType) GetDBType() string {
	if config.IsSQLiteDialect() {
		return "sa.Text()"
	}

	return fmt.Sprintf("postgresql.ARRAY(%s)", t.Type.GetDBType())
}

func (t *ListWrapperType) GetGraphQLType() string {
	if t.Nullable {
		return fmt.Sprintf("[%s]", t.Type.GetGraphQLType())
	}
	return fmt.Sprintf("[%s]!", t.Type.GetGraphQLType())
}

func (t *ListWrapperType) GetTSType() string {
	if t.Nullable {
		return fmt.Sprintf("%s[] | null", t.Type.GetTSType())
	}
	return fmt.Sprintf("%s[]", t.Type.GetTSType())
}

func (t *ListWrapperType) GetNullableType() TSType {
	return &ListWrapperType{
		Type:     t.Type,
		Nullable: true,
	}
}

func (t *ListWrapperType) GetNonNullableType() TSType {
	return &ListWrapperType{
		Type:     t.Type,
		Nullable: false,
	}
}

func (t *ListWrapperType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	var ret = []*tsimport.ImportPath{}

	if !t.Nullable {
		ret = append(ret, tsimport.NewGQLClassImportPath("GraphQLNonNull"))
	}
	ret = append(ret, tsimport.NewGQLClassImportPath("GraphQLList"))
	ret = append(ret, t.Type.GetTSGraphQLImports(input)...)
	return ret
}

func (t *ListWrapperType) GetActionFieldsInfo() *ActionFieldsInfo {
	t2, ok := t.Type.(TSTypeWithActionFields)
	if !ok {
		return nil
	}
	return t2.GetActionFieldsInfo()
}

func (t *ListWrapperType) GetCustomTypeInfo() *CustomTypeInfo {
	t2, ok := t.Type.(TSTypeWithCustomType)
	if !ok {
		return nil
	}
	return t2.GetCustomTypeInfo()
}

func (t *ListWrapperType) GetImportDepsType() *tsimport.ImportPath {
	t2, ok := t.Type.(ImportDepsType)
	if !ok {
		return nil
	}
	return t2.GetImportDepsType()
}

func (t *ListWrapperType) GetTsTypeImports() []*tsimport.ImportPath {
	t2, ok := t.Type.(TSTypeWithImports)
	if !ok {
		return []*tsimport.ImportPath{}
	}
	return t2.GetTsTypeImports()
}

func (t *ListWrapperType) CustomGQLRender(cfg Config, v string) string {
	t2, ok := t.Type.(CustomGQLRenderer)
	if !ok {
		return v
	}

	renderedItem := t2.CustomGQLRender(cfg, "i")
	if renderedItem == "i" {
		return v
	}

	renderedList := fmt.Sprintf("%s.map((i:any) => %s)", v, renderedItem)
	if t.Nullable {
		return fmt.Sprintf("%s ? %s : %s", v, renderedList, v)
	}
	return renderedList
}

func (t *ListWrapperType) ArgImports(cfg Config) []*tsimport.ImportPath {
	t2, ok := t.Type.(CustomGQLRenderer)
	if !ok {
		return []*tsimport.ImportPath{}
	}
	return t2.ArgImports(cfg)
}

type enumType struct {
}

func (t *enumType) getDBTypeForEnumDBType(values []string, typ string) string {
	var sb strings.Builder
	for _, v := range values {
		sb.WriteString(strconv.Quote(v))
		sb.WriteString(", ")
	}
	// TODO eventually provide option to define enum type
	// for now we take it from TSType if that's given since it makes sense to be consistent with that
	// if not provided, we use the name
	// we also need DBTypeName or something too
	enumType := strconv.Quote(names.ToDBColumn(typ))
	sb.WriteString(fmt.Sprintf("name=%s", enumType))
	return fmt.Sprintf("postgresql.ENUM(%s)", sb.String())

}

type StringEnumType struct {
	enumType
	EnumDBType               bool
	Type                     string
	GraphQLType              string
	Values                   []string
	EnumMap                  map[string]string
	DisableUnknownType       bool
	overrideImportPath       *tsimport.ImportPath
	overideGraphQLImportPath *tsimport.ImportPath
	GlobalType               string
}

func (t *StringEnumType) GetDBType() string {
	if t.EnumDBType {
		return t.getDBTypeForEnumDBType(t.Values, t.Type)
	}
	return "sa.Text()"
}

func (t *StringEnumType) SetImportPath(imp *tsimport.ImportPath) *StringEnumType {
	t.overrideImportPath = imp
	return t
}

func (t *StringEnumType) SetGraphQLImportPath(imp *tsimport.ImportPath) *StringEnumType {
	t.overideGraphQLImportPath = imp
	return t
}

func (t *StringEnumType) GetEnumData() *EnumData {
	return &EnumData{
		TSName:             t.Type,
		GraphQLName:        t.GraphQLType,
		Values:             t.Values,
		EnumMap:            t.EnumMap,
		DisableUnknownType: t.DisableUnknownType,
	}
}

func (t *StringEnumType) GetGraphQLType() string {
	return fmt.Sprintf("%s!", t.GraphQLType)
}

func (t *StringEnumType) GetTSType() string {
	return t.Type
}

func (t *StringEnumType) GetTsTypeImports() []*tsimport.ImportPath {
	if t.overrideImportPath != nil {
		return []*tsimport.ImportPath{
			t.overrideImportPath,
		}
	}
	return []*tsimport.ImportPath{
		tsimport.NewTypesEntImportPath(t.Type),
	}
}

func (t *StringEnumType) GetNullableType() TSType {
	return &NullableStringEnumType{
		Type:        t.Type,
		GraphQLType: t.GraphQLType,
		Values:      t.Values,
	}
}

func (t *StringEnumType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	if t.overideGraphQLImportPath != nil {
		return []*tsimport.ImportPath{
			tsimport.NewGQLClassImportPath("GraphQLNonNull"),
			t.overideGraphQLImportPath,
		}
	}
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewLocalGraphQLEntImportPath(t.GraphQLType),
	}
}

func getEnumConvertMap(typ string, disable bool, globalType string, s SchemaType) ConvertDataTypeRet {
	if disable || s.IsGlobalEnumWithDisableUnknownType(globalType) {
		return nil
	}
	return getAllDialectsImportMap(&tsimport.ImportPath{
		ImportPath: "src/ent/generated/types",
		Import:     fmt.Sprintf("convert%s", typ),
	})
}

func getNullableEnumConvertMap(typ string, disable bool, globalType string, s SchemaType) ConvertDataTypeRet {
	if disable || s.IsGlobalEnumWithDisableUnknownType(globalType) {
		return nil
	}
	return getAllDialectsImportMap(&tsimport.ImportPath{
		ImportPath: "src/ent/generated/types",
		Import:     fmt.Sprintf("convertNullable%s", typ),
	})
}

func getListEnumConvertMap(typ string, disable bool, globalType string, s SchemaType) ConvertDataTypeRet {
	if disable || s.IsGlobalEnumWithDisableUnknownType(globalType) {
		return getAllDialectsImportMap(runtimeConverter("convertList"))
	}
	return getAllDialectsImportMap(&tsimport.ImportPath{
		ImportPath: "src/ent/generated/types",
		Import:     fmt.Sprintf("convert%sList", typ),
	})
}

func getNullableListEnumConvertMap(typ string, disable bool, globalType string, s SchemaType) ConvertDataTypeRet {
	if disable || s.IsGlobalEnumWithDisableUnknownType(globalType) {
		return getAllDialectsImportMap(runtimeConverter("convertNullableList"))
	}
	return getAllDialectsImportMap(&tsimport.ImportPath{
		ImportPath: "src/ent/generated/types",
		Import:     fmt.Sprintf("convertNullable%sList", typ),
	})
}

func (t *StringEnumType) Convert(s SchemaType) ConvertDataTypeRet {
	return getEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

func (t *StringEnumType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getListEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

func (t *StringEnumType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getNullableListEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

var _ EnumeratedType = &StringEnumType{}

type NullableStringEnumType struct {
	enumType
	EnumDBType         bool
	Type               string
	GraphQLType        string
	Values             []string
	EnumMap            map[string]string
	DisableUnknownType bool
	GlobalType         string
}

func (t *NullableStringEnumType) GetDBType() string {
	if t.EnumDBType {
		return t.getDBTypeForEnumDBType(t.Values, t.Type)
	}
	return "sa.Text()"
}

func (t *NullableStringEnumType) GetEnumData() *EnumData {
	return &EnumData{
		TSName:             t.Type,
		GraphQLName:        t.GraphQLType,
		Values:             t.Values,
		EnumMap:            t.EnumMap,
		DisableUnknownType: t.DisableUnknownType,
	}
}

func (t *NullableStringEnumType) GetGraphQLType() string {
	return t.GraphQLType
}

func (t *NullableStringEnumType) GetTSType() string {
	return fmt.Sprintf("%s | null", t.Type)
}

func (t *NullableStringEnumType) GetTsTypeImports() []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewTypesEntImportPath(t.Type),
	}
}

func (t *NullableStringEnumType) GetNonNullableType() TSType {
	return &StringEnumType{
		Type:        t.Type,
		GraphQLType: t.GraphQLType,
		Values:      t.Values,
	}
}

func (t *NullableStringEnumType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewLocalGraphQLEntImportPath(t.GraphQLType),
	}
}

func (t *NullableStringEnumType) Convert(s SchemaType) ConvertDataTypeRet {
	return getNullableEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

func (t *NullableStringEnumType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getListEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

func (t *NullableStringEnumType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getNullableListEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

var _ EnumeratedType = &NullableStringEnumType{}

type IntegerEnumType struct {
	Type               string
	GraphQLType        string
	EnumMap            map[string]int
	DeprecatedEnumMap  map[string]int
	DisableUnknownType bool
	GlobalType         string
}

func (t *IntegerEnumType) GetDBType() string {
	return "sa.Integer()"
}

func (t *IntegerEnumType) GetEnumData() *EnumData {
	return &EnumData{
		TSName:               t.Type,
		GraphQLName:          t.GraphQLType,
		IntEnumMap:           t.EnumMap,
		DeprecatedIntEnumMap: t.DeprecatedEnumMap,
		DisableUnknownType:   t.DisableUnknownType,
	}
}

func (t *IntegerEnumType) GetGraphQLType() string {
	return fmt.Sprintf("%s!", t.GraphQLType)
}

func (t *IntegerEnumType) GetTSType() string {
	return t.Type
}

func (t *IntegerEnumType) GetTsTypeImports() []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewTypesEntImportPath(t.Type),
	}
}

func (t *IntegerEnumType) GetNullableType() TSType {
	return &NullableIntegerEnumType{
		Type:              t.Type,
		GraphQLType:       t.GraphQLType,
		EnumMap:           t.EnumMap,
		DeprecatedEnumMap: t.DeprecatedEnumMap,
	}
}

func (t *IntegerEnumType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewLocalGraphQLEntImportPath(t.GraphQLType),
	}
}

func (t *IntegerEnumType) Convert(s SchemaType) ConvertDataTypeRet {
	return getEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

func (t *IntegerEnumType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getListEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

func (t *IntegerEnumType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getNullableListEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

var _ EnumeratedType = &IntegerEnumType{}

type NullableIntegerEnumType struct {
	Type               string
	GraphQLType        string
	EnumMap            map[string]int
	DeprecatedEnumMap  map[string]int
	DisableUnknownType bool
	GlobalType         string
}

func (t *NullableIntegerEnumType) GetDBType() string {
	return "sa.Integer()"
}

func (t *NullableIntegerEnumType) GetEnumData() *EnumData {
	return &EnumData{
		TSName:               t.Type,
		GraphQLName:          t.GraphQLType,
		IntEnumMap:           t.EnumMap,
		DeprecatedIntEnumMap: t.DeprecatedEnumMap,
		DisableUnknownType:   t.DisableUnknownType,
	}
}

func (t *NullableIntegerEnumType) GetGraphQLType() string {
	return t.GraphQLType
}

func (t *NullableIntegerEnumType) GetTSType() string {
	return fmt.Sprintf("%s | null", t.Type)
}

func (t *NullableIntegerEnumType) GetTsTypeImports() []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewTypesEntImportPath(t.Type),
	}
}

func (t *NullableIntegerEnumType) GetNonNullableType() TSType {
	return &IntegerEnumType{
		Type:              t.Type,
		GraphQLType:       t.GraphQLType,
		EnumMap:           t.EnumMap,
		DeprecatedEnumMap: t.DeprecatedEnumMap,
	}
}

func (t *NullableIntegerEnumType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewLocalGraphQLEntImportPath(t.GraphQLType),
	}
}

func (t *NullableIntegerEnumType) Convert(s SchemaType) ConvertDataTypeRet {
	return getNullableEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

func (t *NullableIntegerEnumType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getListEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

func (t *NullableIntegerEnumType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getNullableListEnumConvertMap(t.Type, t.DisableUnknownType, t.GlobalType, s)
}

var _ EnumeratedType = &NullableIntegerEnumType{}

type arrayListType struct {
}

func (t *arrayListType) getDBType(elemType TSType) string {
	if config.IsSQLiteDialect() {
		return "sa.Text()"
	}

	return fmt.Sprintf("postgresql.ARRAY(%s)", elemType.GetDBType())
}

func (t *arrayListType) getTsTypeImports(elemType TSType) []*tsimport.ImportPath {
	t2, ok := elemType.(TSTypeWithImports)
	if !ok {
		return []*tsimport.ImportPath{}
	}
	return t2.GetTsTypeImports()
}

type ArrayListType struct {
	arrayListType
	ElemType           TSType
	ElemDBTypeNotArray bool
}

func (t *ArrayListType) GetDBType() string {
	if t.ElemDBTypeNotArray {
		return t.ElemType.GetDBType()
	}
	return t.getDBType(t.ElemType)
}

func (t *ArrayListType) GetGraphQLType() string {
	return fmt.Sprintf("[%s]!", t.ElemType.GetGraphQLType())
}

func (t *ArrayListType) GetTSType() string {
	return listTSType(t.ElemType)
}

func listTSType(elem TSType) string {
	if IsNullable(elem) {
		return fmt.Sprintf("(%s)[]", elem.GetTSType())
	}
	return elem.GetTSType() + "[]"
}

func (t *ArrayListType) GetTsTypeImports() []*tsimport.ImportPath {
	return t.getTsTypeImports(t.ElemType)
}

func (t *ArrayListType) GetNullableType() TSType {
	return &NullableArrayListType{
		ElemType:           t.ElemType,
		ElemDBTypeNotArray: t.ElemDBTypeNotArray,
	}
}

func (t *ArrayListType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	ret := []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLClassImportPath("GraphQLList"),
	}
	ret = append(ret, t.ElemType.GetTSGraphQLImports(input)...)
	return ret
}

// Element nullability controls validation. A nullable element without its
// own list decoder still uses the underlying type's conversion.
func listConversion(s SchemaType, elem TSType, nullableList bool) ConvertDataTypeRet {
	converter, ok := elem.(convertListElemType)
	if !ok {
		if nullable, hasBase := elem.(NonNullableType); hasBase {
			converter, ok = nullable.GetNonNullableType().(convertListElemType)
		}
	}
	if ok {
		if nullableList {
			return converter.convertNullableListWithItem(s)
		}
		return converter.convertListWithItem(s)
	}
	// SQLite stores lists as JSON text. Alias runtime helpers so a generated
	// enum named List can use its own convertList function in the same file.
	if nullableList {
		return getSqliteImportMap(runtimeConverter("convertNullableList"))
	}
	return getSqliteImportMap(runtimeConverter("convertList"))
}

func (t *ArrayListType) Convert(s SchemaType) ConvertDataTypeRet {
	return listConversion(s, t.ElemType, false)
}

func (t *ArrayListType) GetImportDepsType() *tsimport.ImportPath {
	t2, ok := t.ElemType.(ImportDepsType)
	if !ok {
		return nil
	}
	return t2.GetImportDepsType()
}

func (t *ArrayListType) GetSubFields() interface{} {
	t2, ok := t.ElemType.(TSWithSubFields)
	if !ok {
		return nil
	}
	return t2.GetSubFields()
}

func (t *ArrayListType) GetCustomTypeInfo() *CustomTypeInfo {
	t2, ok := t.ElemType.(TSTypeWithCustomType)
	if !ok {
		return nil
	}
	return t2.GetCustomTypeInfo()
}

func (t *ArrayListType) CustomGQLRender(cfg Config, v string) string {
	t2, ok := t.ElemType.(CustomGQLRenderer)
	if !ok {
		return v
	}

	// nothing to do here.
	if t2.CustomGQLRender(cfg, v) == v {
		return v
	}

	return fmt.Sprintf("%s.map((i:any) => %s)", v, t2.CustomGQLRender(cfg, "i"))
}

func (t *ArrayListType) ArgImports(cfg Config) []*tsimport.ImportPath {
	t2, ok := t.ElemType.(CustomGQLRenderer)
	if !ok {
		return []*tsimport.ImportPath{}
	}
	return t2.ArgImports(cfg)
}

type NullableArrayListType struct {
	arrayListType
	ElemType           TSType
	ElemDBTypeNotArray bool
}

func (t *NullableArrayListType) GetDBType() string {
	if t.ElemDBTypeNotArray {
		return t.ElemType.GetDBType()
	}
	return t.getDBType(t.ElemType)
}

func (t *NullableArrayListType) GetTsTypeImports() []*tsimport.ImportPath {
	return t.getTsTypeImports(t.ElemType)
}

func (t *NullableArrayListType) GetNonNullableType() TSType {
	return &ArrayListType{
		ElemType:           t.ElemType,
		ElemDBTypeNotArray: t.ElemDBTypeNotArray,
	}
}

func (t *NullableArrayListType) GetGraphQLType() string {
	return fmt.Sprintf("[%s]", t.ElemType.GetGraphQLType())
}

func (t *NullableArrayListType) GetTSType() string {
	return listTSType(t.ElemType) + " | null"
}

func (t *NullableArrayListType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	ret := []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLList"),
	}
	ret = append(ret, t.ElemType.GetTSGraphQLImports(input)...)
	return ret
}

// TODO why is there ListWrapperType (for ActionFields)
// and NullableArrayListType /ArrayListType for regular lists?
// TODO GetCustomTypeInfo
func (t *NullableArrayListType) Convert(s SchemaType) ConvertDataTypeRet {
	return listConversion(s, t.ElemType, true)
}

func (t *NullableArrayListType) GetImportDepsType() *tsimport.ImportPath {
	t2, ok := t.ElemType.(ImportDepsType)
	if !ok {
		return nil
	}
	return t2.GetImportDepsType()
}

func (t *NullableArrayListType) GetSubFields() interface{} {
	t2, ok := t.ElemType.(TSWithSubFields)
	if !ok {
		return nil
	}
	return t2.GetSubFields()
}

func (t *NullableArrayListType) GetCustomTypeInfo() *CustomTypeInfo {
	t2, ok := t.ElemType.(TSTypeWithCustomType)
	if !ok {
		return nil
	}
	return t2.GetCustomTypeInfo()
}

func (t *NullableArrayListType) CustomGQLRender(cfg Config, v string) string {
	t2, ok := t.ElemType.(CustomGQLRenderer)
	if !ok {
		return v
	}

	// nothing to do here.
	if t2.CustomGQLRender(cfg, v) == v {
		return v
	}

	// TODO need an undefined vs null flag?
	return fmt.Sprintf("%s ? %s.map((i:any) => %s) : undefined", v, v, t2.CustomGQLRender(cfg, "i"))
}

func (t *NullableArrayListType) ArgImports(cfg Config) []*tsimport.ImportPath {
	t2, ok := t.ElemType.(CustomGQLRenderer)
	if !ok {
		return []*tsimport.ImportPath{}
	}
	return t2.ArgImports(cfg)
}

type CommonJSONType struct {
	ImportType *tsimport.ImportPath
	// input SubFields. not typed because of circular dependencies
	SubFields              interface{}
	UnionFields            interface{}
	CustomTsInterface      string
	CustomGraphQLInterface string
	GlobalType             string
}

func (t *CommonJSONType) getDBType(jsonb bool) string {
	if config.IsSQLiteDialect() {
		return "sa.Text()"
	}
	if jsonb {
		return "postgresql.JSONB"
	}
	return "postgresql.JSON"
}

func (t *CommonJSONType) GetGraphQLType() string {
	if t.CustomGraphQLInterface != "" {
		return t.CustomGraphQLInterface + "!"
	}
	return "JSON!"
}

func (t *CommonJSONType) getTSTypeFromInfo(impType *tsimport.ImportPath) string {
	var typ string
	if impType != nil {
		typ = impType.Import
	} else if t.CustomTsInterface != "" {
		typ = t.CustomTsInterface
	}
	return typ
}

func (t *CommonJSONType) getTsType(nullable bool, impType *tsimport.ImportPath) string {
	typ := t.getTSTypeFromInfo(impType)
	if typ == "" {
		return "any"
	}
	if nullable {
		return typ + " | null"
	}
	return typ
}

func (t *CommonJSONType) GetTsTypeImports() []*tsimport.ImportPath {
	return t.getTsTypeImports(t.ImportType)
}

func (t *CommonJSONType) getTsTypeImports(impType *tsimport.ImportPath) []*tsimport.ImportPath {
	if impType != nil {
		return []*tsimport.ImportPath{
			impType,
		}
	}
	typ := t.getTSTypeFromInfo(impType)
	if typ == "" {
		return nil
	}

	return []*tsimport.ImportPath{
		tsimport.NewTypesEntImportPath(typ),
	}
}

func (t *CommonJSONType) getJSONGraphQLType(gqlType string, input bool) *tsimport.ImportPath {
	if t.SubFields == nil && t.UnionFields == nil && t.GlobalType == "" {
		// TODO https://github.com/taion/graphql-type-json
		return tsimport.NewGraphQLJSONImportPath("GraphQLJSON")
	}
	if input {
		return tsimport.NewLocalGraphQLInputEntImportPath(gqlType)
	}
	return tsimport.NewLocalGraphQLEntImportPath(gqlType)
}

func (t *CommonJSONType) GetImportType() Import {
	return &JSONImport{}
}

func (t *CommonJSONType) GetImportDepsType() *tsimport.ImportPath {
	return t.ImportType
}

func (t *CommonJSONType) GetSubFields() interface{} {
	return t.SubFields
}

func (t *CommonJSONType) GetUnionFields() interface{} {
	return t.UnionFields
}

func (t *CommonJSONType) GetCustomTypeInfo() *CustomTypeInfo {
	typ := CustomInterface
	if t.UnionFields != nil {
		typ = CustomUnion
	}
	return &CustomTypeInfo{
		TSInterface:      t.CustomTsInterface,
		GraphQLInterface: t.CustomGraphQLInterface,
		Type:             typ,
	}
}

func (t *CommonJSONType) GetCustomGraphQLInterface() string {
	return t.CustomGraphQLInterface
}

type JSONType struct {
	CommonJSONType
}

func (t *JSONType) GetDBType() string {
	return t.getDBType(false)
}

func (t *JSONType) GetTSType() string {
	return t.getTsType(false, t.ImportType)
}

func (t *JSONType) GetNullableType() TSType {
	ret := &NullableJSONType{}
	ret.ImportType = t.ImportType
	ret.SubFields = t.SubFields
	ret.UnionFields = t.UnionFields
	ret.CustomGraphQLInterface = t.CustomGraphQLInterface
	ret.CustomTsInterface = t.CustomTsInterface
	ret.GlobalType = t.GlobalType
	return ret
}

func (t *JSONType) Convert(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertJSON"))
}

func (t *JSONType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertJSONList"))
}

func (t *JSONType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableJSONList"))
}

func (t *JSONType) GetImportDepsType() *tsimport.ImportPath {
	return t.ImportType
}

func (t *JSONType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		t.getJSONGraphQLType(t.CustomGraphQLInterface, input),
	}
}

type NullableJSONType struct {
	CommonJSONType
}

func (t *NullableJSONType) GetDBType() string {
	return t.getDBType(false)
}

func (t *NullableJSONType) GetTSType() string {
	return t.getTsType(true, t.ImportType)
}

func (t *NullableJSONType) GetGraphQLType() string {
	if t.CustomGraphQLInterface != "" {
		return t.CustomGraphQLInterface
	}
	return "JSON"
}

func (t *NullableJSONType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		t.getJSONGraphQLType(t.CustomGraphQLInterface, input),
	}
}

func (t *NullableJSONType) Convert(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableJSON"))
}

func (t *NullableJSONType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertJSONList"))
}

func (t *NullableJSONType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableJSONList"))
}

func (t *NullableJSONType) GetNonNullableType() TSType {
	ret := &JSONType{}
	ret.ImportType = t.ImportType
	ret.SubFields = t.SubFields
	ret.UnionFields = t.UnionFields
	ret.CustomGraphQLInterface = t.CustomGraphQLInterface
	ret.CustomTsInterface = t.CustomTsInterface
	ret.GlobalType = t.GlobalType
	return ret
}

func (t *NullableJSONType) GetImportDepsType() *tsimport.ImportPath {
	return t.ImportType
}

type JSONBType struct {
	CommonJSONType
}

func (t *JSONBType) GetDBType() string {
	return t.getDBType(true)
}

func (t *JSONBType) GetTSType() string {
	return t.getTsType(false, t.ImportType)
}

func (t *JSONBType) GetNullableType() TSType {
	ret := &NullableJSONBType{}
	ret.ImportType = t.ImportType
	ret.SubFields = t.SubFields
	ret.UnionFields = t.UnionFields
	ret.CustomGraphQLInterface = t.CustomGraphQLInterface
	ret.CustomTsInterface = t.CustomTsInterface
	ret.GlobalType = t.GlobalType
	return ret
}

func (t *JSONBType) Convert(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertJSON"))
}

func (t *JSONBType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertJSONList"))
}

func (t *JSONBType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableJSONList"))
}

func (t *JSONBType) GetImportDepsType() *tsimport.ImportPath {
	return t.ImportType
}

func (t *JSONBType) GetImportType() Import {
	return &JSONBImport{}
}

func (t *JSONBType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		t.getJSONGraphQLType(t.CustomGraphQLInterface, input),
	}
}

type NullableJSONBType struct {
	CommonJSONType
}

func (t *NullableJSONBType) GetDBType() string {
	return t.getDBType(true)
}

func (t *NullableJSONBType) GetTSType() string {
	return t.getTsType(true, t.ImportType)
}

func (t *NullableJSONBType) GetGraphQLType() string {
	if t.CustomGraphQLInterface != "" {
		return t.CustomGraphQLInterface
	}
	return "JSON"
}

func (t *NullableJSONBType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		t.getJSONGraphQLType(t.CustomGraphQLInterface, input),
	}
}

func (t *NullableJSONBType) GetNonNullableType() TSType {
	ret := &JSONBType{}
	ret.ImportType = t.ImportType
	ret.SubFields = t.SubFields
	ret.UnionFields = t.UnionFields
	ret.CustomGraphQLInterface = t.CustomGraphQLInterface
	ret.CustomTsInterface = t.CustomTsInterface
	ret.GlobalType = t.GlobalType
	return ret
}

func (t *NullableJSONBType) Convert(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableJSON"))
}

func (t *NullableJSONBType) convertListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertJSONList"))
}

func (t *NullableJSONBType) convertNullableListWithItem(s SchemaType) ConvertDataTypeRet {
	return getSqliteImportMap(tsimport.NewEntImportPath("convertNullableJSONList"))
}

func (t *NullableJSONBType) GetImportType() Import {
	return &JSONBImport{}
}

type ByteaType struct {
}

func (t *ByteaType) GetDBType() string {
	return "postgresql.BYTEA()"
}

func (t *ByteaType) GetGraphQLType() string {
	return "Byte!"
}

func (t *ByteaType) GetTSType() string {
	return "Buffer"
}

func (t *ByteaType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGraphQLScalarsImportPath("GraphQLByte"),
	}
}

func (t *ByteaType) GetTsTypeImports() []*tsimport.ImportPath {
	return []*tsimport.ImportPath{}
}

// only need these for the string text one
// convertNullableTextToBuffer
//
//	func (t *ByteaType) Convert(s SchemaType) ConvertDataTypeRet {
//		return getAllDialectsImportMap(tsimport.NewEntImportPath("convertTextToBuffer"))
//	}
func (t *ByteaType) GetNullableType() TSType {
	return &NullableByteaType{}
}

type NullableByteaType struct {
}

func (t *NullableByteaType) GetDBType() string {
	return "postgresql.BYTEA()"
}

func (t *NullableByteaType) GetGraphQLType() string {
	return "Byte"
}

func (t *NullableByteaType) GetTSType() string {
	return "Buffer | null"
}

func (t *NullableByteaType) GetTSGraphQLImports(input bool) []*tsimport.ImportPath {
	return []*tsimport.ImportPath{
		tsimport.NewGraphQLScalarsImportPath("GraphQLByte"),
	}
}

func (t *NullableByteaType) GetTsTypeImports() []*tsimport.ImportPath {
	return []*tsimport.ImportPath{}
}

func (t *NullableByteaType) GetNonNullableType() TSType {
	return &ByteaType{}
}

type BinaryTextType struct {
	ByteaType
}

func (t *BinaryTextType) GetDBType() string {
	return "sa.Text()"
}

func (t *BinaryTextType) Convert(s SchemaType) ConvertDataTypeRet {
	return getAllDialectsImportMap(tsimport.NewEntImportPath("convertTextToBuffer"))
}

func (t *BinaryTextType) GetNullableType() TSType {
	return &NullableBinaryTextType{}
}

type NullableBinaryTextType struct {
	NullableByteaType
}

func (t *NullableBinaryTextType) GetDBType() string {
	return "sa.Text()"
}

func (t *NullableBinaryTextType) GetNonNullableType() TSType {
	return &BinaryTextType{}
}

func (t *NullableBinaryTextType) Convert(s SchemaType) ConvertDataTypeRet {
	return getAllDialectsImportMap(tsimport.NewEntImportPath("convertNullableTextToBuffer"))
}

var _ ConvertDataType = &BinaryTextType{}
var _ ConvertDataType = &NullableBinaryTextType{}
var _ TSTypeWithImports = &ByteaType{}
var _ TSTypeWithImports = &NullableByteaType{}

func IsImportDepsType(t Type) bool {
	_, ok := t.(ImportDepsType)
	return ok
}

func ConvertFuncs(t Type, s SchemaType) []string {
	imps := ConvertImportPaths(t, s)
	if imps == nil {
		return nil
	}
	var ret []string
	for _, imp := range imps {
		ret = append(ret, imp.Import)
	}
	return ret
}

func PostgresConvertFuncs(t Type) []string {
	imps := PostgresConvertImportPaths(t)
	if imps == nil {
		return nil
	}
	var ret []string
	for _, imp := range imps {
		ret = append(ret, imp.Import)
	}
	return ret
}

func ConvertImportPaths(t Type, s SchemaType) []*tsimport.ImportPath {
	tt, ok := t.(ConvertDataType)
	if !ok {
		return nil
	}

	m := tt.Convert(s)
	return m[config.GetDialect()]
}

// Separate runtime helpers from application converters such as convertList
// generated for an enum named List in the same entity.
func runtimeConverter(name string) *tsimport.ImportPath {
	imp := tsimport.NewEntImportPath("ent" + strings.ToUpper(name[:1]) + name[1:])
	imp.OriginalImport = name
	return imp
}

func PostgresConvertImportPaths(t Type) []*tsimport.ImportPath {
	if config.GetDialect() != config.Postgres {
		return nil
	}
	switch tt := t.(type) {
	case *DateType:
		return []*tsimport.ImportPath{runtimeConverter("convertDBDate")}
	case *NullableDateType:
		return []*tsimport.ImportPath{runtimeConverter("convertNullableDBDate")}
	case *ArrayListType:
		return postgresListConvertImportPaths(tt.ElemType, false)
	case *NullableArrayListType:
		return postgresListConvertImportPaths(tt.ElemType, true)
	default:
		return nil
	}
}

func postgresListConvertImportPaths(elem TSType, nullable bool) []*tsimport.ImportPath {
	if _, ok := elem.(EnumeratedType); ok {
		return nil
	}

	var imp string
	switch elem.(type) {
	case *DateType, *NullableDateType:
		if nullable {
			imp = "convertNullableDBDateList"
		} else {
			imp = "convertDBDateList"
		}
	default:
		if nullable {
			imp = "convertNullableList"
		} else {
			imp = "convertList"
		}
	}
	return []*tsimport.ImportPath{runtimeConverter(imp)}
}

// ListElementType returns the element of a stored array. ListWrapperType
// wraps action arguments and does not describe a stored field.
func ListElementType(t Type) TSType {
	switch list := t.(type) {
	case *ArrayListType:
		return list.ElemType
	case *NullableArrayListType:
		return list.ElemType
	}
	return nil
}

func JSONConvertFunc(t Type) string {
	elem := ListElementType(t)
	if elem != nil {
		t = elem
	}
	// readField handles null values before calling the decoder.
	if nullable, ok := t.(NonNullableType); ok {
		t = nullable.GetNonNullableType()
	}
	if converter, ok := t.(JSONConverter); ok {
		return converter.JSONDecoder(elem != nil)
	}
	return ""
}

func GetEnumType(t Type) (EnumeratedType, bool) {
	if elem := ListElementType(t); elem != nil {
		t = elem
	}
	enum, ok := t.(EnumeratedType)
	return enum, ok
}

// TODO need an interface for this
func IsListType(t Type) bool {
	_, ok := t.(*ArrayListType)
	_, ok2 := t.(*NullableArrayListType)
	_, ok3 := t.(*ListWrapperType)
	return ok || ok2 || ok3
}

func IsJSONBType(t Type) bool {
	_, ok := t.(*JSONBType)
	_, ok2 := t.(*NullableJSONBType)
	return ok || ok2
}

func IsIDType(t Type) bool {
	_, ok := t.(*IDType)
	_, ok2 := t.(*NullableIDType)
	return ok || ok2
}

func IsNullable(t Type) bool {
	_, ok := t.(NonNullableType)
	return ok
}

func IsStringDBType(t Type) bool {
	_, ok := t.(*StringType)
	_, ok2 := t.(*NullableStringType)
	_, ok3 := t.(*StringEnumType)
	_, ok4 := t.(*NullableStringEnumType)
	return ok || ok2 || ok3 || ok4
}
