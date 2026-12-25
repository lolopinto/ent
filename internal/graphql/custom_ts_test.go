package graphql

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/codepath"
	"github.com/lolopinto/ent/internal/file"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/enum"
	"github.com/lolopinto/ent/internal/schema/input"
	"github.com/lolopinto/ent/internal/schema/testhelper"
	"github.com/lolopinto/ent/internal/tsimport"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func getConfig(t *testing.T, dirPath string) *codegen.Config {
	cfg, err := codegen.NewConfig(filepath.Join(dirPath, "src/schema"), "")
	require.Nil(t, err)
	return cfg
}

func validateDefaultCustomTypes(t *testing.T, customData *CustomData) {
	// GraphQLJSON and GraphQLTime
	require.GreaterOrEqual(t, len(customData.CustomTypes), 2)

	json := customData.CustomTypes["GraphQLJSON"]
	require.NotNil(t, json)
	assert.Equal(t, json.Type, "GraphQLJSON")
	assert.Equal(t, json.ImportPath, "graphql-type-json")
	assert.NotNil(t, json.ScalarInfo)

	time := customData.CustomTypes["GraphQLTime"]
	require.NotNil(t, time)
	assert.Equal(t, time.Type, "GraphQLTime")
	// see custom_graphql.ts for blah here
	assert.Contains(t, []string{codepath.GraphQLPackage, "../graphql/scalars/time"}, time.ImportPath)
	assert.NotNil(t, time.ScalarInfo)

	assert.NotContains(t, customData.CustomTypes, "GraphQLByte")
}

func TestCustomMutation(t *testing.T) {
	// simple test that just tests the entire flow.
	// very complicated but simplest no-frills way to test things
	m := map[string]string{
		"contact.ts": testhelper.GetCodeWithSchema(`
			import {EntSchema, StringType} from "{schema}";

			const Contact = new EntSchema({
				fields: {
					firstName: StringType(),
					lastName: StringType(),
				},
			});
			export default Contact;
		`),
	}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	schemaDir := filepath.Join(dirPath, "src", "graphql", "mutations", "auth")
	require.NoError(t, os.MkdirAll(schemaDir, os.ModePerm))

	code := testhelper.GetCodeWithSchema(`
			import {gqlMutation} from "{graphql}";

			export class AuthResolver {
			  @gqlMutation({ 
					class: "AuthResolver", 
					name: "emailAvailable", 
					type: Boolean, 
					async: true, 
					args: [
						{
							name: "email",
							type:	'String',		
						},
					],
				})
			  async emailAvailableMutation(email: string) {
					return false;
				}
		  }
		`)

	path := filepath.Join(schemaDir, "auth.ts")
	require.NoError(t, os.WriteFile(path, []byte(code), os.ModePerm))

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	require.Len(t, s.customData.Args, 0)
	require.Len(t, s.customData.Inputs, 0)
	require.Len(t, s.customData.Objects, 0)
	require.Len(t, s.customData.Fields, 0)
	require.Len(t, s.customData.Queries, 0)
	require.Len(t, s.customData.Mutations, 1)
	require.Len(t, s.customData.Classes, 1)
	require.Len(t, s.customData.Files, 1)
	validateDefaultCustomTypes(t, s.customData)

	item := s.customData.Mutations[0]
	assert.Equal(t, item.Node, "AuthResolver")
	assert.Equal(t, item.GraphQLName, "emailAvailable")
	assert.Equal(t, item.FunctionName, "emailAvailableMutation")
	assert.Equal(t, item.FieldType, AsyncFunction)

	require.Len(t, item.Args, 1)
	arg := item.Args[0]
	assert.Equal(t, arg.Name, "email")
	assert.Equal(t, arg.Type, "String")
	assert.Equal(t, arg.Nullable, NullableItem(""))
	assert.Equal(t, arg.List, false)
	assert.Equal(t, arg.IsContextArg, false)
	assert.Equal(t, arg.TSType, "string")

	require.Len(t, item.Results, 1)
	result := item.Results[0]
	assert.Equal(t, result.Name, "")
	assert.Equal(t, result.Type, "Boolean")
	assert.Equal(t, result.Nullable, NullableItem(""))
	assert.Equal(t, result.List, false)
	assert.Equal(t, result.IsContextArg, false)
	assert.Equal(t, result.TSType, "boolean")

	require.Len(t, s.customQueries, 0)
	require.Len(t, s.customMutations, 1)

	gqlNode := s.customMutations[0]
	assert.Len(t, gqlNode.connections, 0)
	assert.Len(t, gqlNode.ActionDependents, 0)
	assert.Equal(t, gqlNode.Field, &item)
	assert.True(t, strings.HasSuffix(gqlNode.FilePath, "src/graphql/generated/mutations/email_available_type.ts"))

	objData := gqlNode.ObjData
	require.NotNil(t, objData)
	assert.Nil(t, objData.NodeData)
	assert.Equal(t, objData.Node, "AuthResolver")
	assert.Len(t, objData.Enums, 0)
	assert.Len(t, objData.GQLNodes, 0)

	fcfg := objData.FieldConfig
	require.NotNil(t, fcfg)

	assert.True(t, fcfg.Exported)
	assert.Equal(t, fcfg.Name, "EmailAvailableType")
	assert.Equal(t, fcfg.Arg, "EmailAvailableArgs")
	assert.Equal(t, fcfg.ResolveMethodArg, "args")
	assert.Equal(t, fcfg.ReturnTypeHint, "")
	assert.Equal(t, fcfg.TypeImports, []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLBoolean"),
	})
	assert.Equal(t, fcfg.ArgImports, []*tsimport.ImportPath{
		{
			Import:     "AuthResolver",
			ImportPath: "src/graphql/mutations/auth/auth",
		},
	})
	assert.Equal(t, fcfg.Args, []*fieldConfigArg{
		{
			Name: "email",
			Imports: []*tsimport.ImportPath{
				tsimport.NewGQLClassImportPath("GraphQLNonNull"),
				tsimport.NewGQLImportPath("GraphQLString"),
			},
		},
	})
	assert.Equal(t, fcfg.FunctionContents, []string{
		"const r = new AuthResolver();",
		"return r.emailAvailableMutation(args.email);",
	})
}

func TestCustomInputRenamed(t *testing.T) {
	m := map[string]string{
		"contact_schema.ts": testhelper.GetCodeWithSchema(`
			import {EntSchema, StringType} from "{schema}";

			const ContactSchema = new EntSchema({
				fields: {
					firstName: StringType(),
					lastName: StringType(),
				},
			});
			export default ContactSchema;
		`),
	}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	schemaDir := filepath.Join(dirPath, "src", "graphql", "mutations", "auth")
	require.NoError(t, os.MkdirAll(schemaDir, os.ModePerm))

	code := testhelper.GetCodeWithSchema(`
			import type {Context} from "{root}";
			import {gqlMutation, gqlInputObjectType, gqlField, gqlContextType} from "{graphql}";

			@gqlInputObjectType({
			  name: "EmailAvailableArg",
			})
			export class EmailAvailableInput {
				@gqlField({
					class: "EmailAvailableInput",
					type: String,
				})
				email: string;

				constructor(email: string) {
					this.email = email;
				}
			}

			export class AuthResolver {
			  @gqlMutation({ 
					class: "AuthResolver", 
					name: "emailAvailable", 
					type: Boolean, 
					async: true, 
					args: [
						{
							name: "input",
							type:	'EmailAvailableInput',		
						},
						gqlContextType(),
					],
				})
			  async emailAvailableMutation(input: EmailAvailableInput, context: Context) {
					return false;
				}
		  }
		`)

	path := filepath.Join(schemaDir, "auth.ts")
	require.NoError(t, os.WriteFile(path, []byte(code), os.ModePerm))

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	require.Len(t, s.customData.Args, 0)
	require.Len(t, s.customData.Inputs, 1)
	require.Len(t, s.customData.Objects, 0)
	require.Len(t, s.customData.Fields, 1)
	require.Len(t, s.customData.Queries, 0)
	require.Len(t, s.customData.Mutations, 1)
	require.Len(t, s.customData.Classes, 2)
	require.Len(t, s.customData.Files, 1)
	validateDefaultCustomTypes(t, s.customData)

	item := s.customData.Mutations[0]
	assert.Equal(t, item.Node, "AuthResolver")
	assert.Equal(t, item.GraphQLName, "emailAvailable")
	assert.Equal(t, item.FunctionName, "emailAvailableMutation")
	assert.Equal(t, item.FieldType, AsyncFunction)

	require.Len(t, item.Args, 2)
	assert.True(t, item.Args[1].IsContextArg)
	arg := item.Args[0]
	assert.Equal(t, arg.Name, "input")
	assert.Equal(t, arg.Type, "EmailAvailableInput")
	assert.Equal(t, arg.Nullable, NullableItem(""))
	assert.Equal(t, arg.List, false)
	assert.Equal(t, arg.IsContextArg, false)
	assert.Equal(t, arg.TSType, "")

	require.Len(t, item.Results, 1)
	result := item.Results[0]
	assert.Equal(t, result.Name, "")
	assert.Equal(t, result.Type, "Boolean")
	assert.Equal(t, result.Nullable, NullableItem(""))
	assert.Equal(t, result.List, false)
	assert.Equal(t, result.IsContextArg, false)
	assert.Equal(t, result.TSType, "boolean")

	require.Len(t, s.customQueries, 0)
	require.Len(t, s.customMutations, 1)

	gqlNode := s.customMutations[0]
	assert.Len(t, gqlNode.connections, 0)
	assert.Len(t, gqlNode.ActionDependents, 0)
	assert.Equal(t, gqlNode.Field, &item)
	assert.True(t, strings.HasSuffix(gqlNode.FilePath, "src/graphql/generated/mutations/email_available_type.ts"))

	objData := gqlNode.ObjData
	require.NotNil(t, objData)
	assert.Nil(t, objData.NodeData)
	assert.Equal(t, objData.Node, "AuthResolver")
	assert.Len(t, objData.Enums, 0)
	assert.Len(t, objData.GQLNodes, 1) // EmailAvailableInput

	node := objData.GQLNodes[0]
	assert.Equal(t, node.Node, "EmailAvailableArg")
	assert.Equal(t, node.Type, "EmailAvailableArgType")

	fcfg := objData.FieldConfig
	require.NotNil(t, fcfg)

	assert.True(t, fcfg.Exported)
	assert.Equal(t, fcfg.Name, "EmailAvailableType")
	assert.Equal(t, fcfg.Arg, "{ [input: string]: EmailAvailableInput}")
	assert.Equal(t, fcfg.ResolveMethodArg, "{ input }")
	assert.Equal(t, fcfg.ReturnTypeHint, "")
	assert.Equal(t, fcfg.TypeImports, []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLBoolean"),
	})
	assert.Equal(t, fcfg.ArgImports, []*tsimport.ImportPath{
		{
			Import:     "EmailAvailableInput",
			ImportPath: "src/graphql/mutations/auth/auth",
		},
		{
			Import:     "AuthResolver",
			ImportPath: "src/graphql/mutations/auth/auth",
		},
	})
	assert.Equal(t, fcfg.Args, []*fieldConfigArg{
		{
			Name: "input",
			Imports: []*tsimport.ImportPath{
				tsimport.NewGQLClassImportPath("GraphQLNonNull"),
				{Import: "EmailAvailableArgType"},
			},
		},
	})
	assert.Equal(t, fcfg.FunctionContents, []string{
		"const r = new AuthResolver();",
		"return r.emailAvailableMutation({email:input.email},context);",
	})
}

func TestNestedCustomMutationInputAndPayloadImports(t *testing.T) {
	dir, err := os.MkdirTemp(".", "project")
	require.NoError(t, err)
	defer os.RemoveAll(dir)
	dir, err = filepath.Abs(dir)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, map[string]string{
		"guest.ts": testhelper.GetCodeWithSchema(`
			import { EntSchema, StringType } from "{schema}";
			export default new EntSchema({fields: {name: StringType()}});
		`),
	}, testhelper.TempDir(dir))

	mutations := filepath.Join(dir, "src", "graphql", "mutations")
	require.NoError(t, os.MkdirAll(mutations, 0755))
	code := testhelper.GetCodeWithSchema(`
		import {gqlMutation, gqlInputObjectType, gqlObjectType, gqlField} from "{graphql}";

		@gqlInputObjectType()
		export class InviteInput {
			@gqlField({class: "InviteInput", type: String})
			email: string;
		}
		@gqlObjectType()
		export class InvitePayload {
			@gqlField({class: "InvitePayload", type: Boolean})
			sent: boolean;
		}
		@gqlInputObjectType()
		export class RegisterInput {
			@gqlField({class: "RegisterInput", type: InviteInput, nullable: true})
			plusOne: InviteInput | null;
		}
		@gqlObjectType()
		export class RegisterPayload {
			@gqlField({class: "RegisterPayload", type: InvitePayload, nullable: true})
			plusOne: InvitePayload | null;
		}
		export class GuestResolver {
			@gqlMutation({class: "GuestResolver", type: InvitePayload, args: [{name: "input", type: InviteInput}]})
			invite(input: InviteInput) { return new InvitePayload(); }

			@gqlMutation({class: "GuestResolver", type: RegisterPayload, args: [{name: "input", type: RegisterInput}]})
			register(input: RegisterInput) { return new RegisterPayload(); }
		}
	`)
	require.NoError(t, os.WriteFile(filepath.Join(mutations, "guest.ts"), []byte(code), 0644))

	s, err := buildSchema(&codegen.Processor{Schema: schema, Config: getConfig(t, dir)}, true)
	require.NoError(t, err)
	require.Len(t, s.customMutations, 2)
	imports := map[string]string{}
	for _, mutation := range s.customMutations {
		if mutation.Field.GraphQLName != "register" {
			continue
		}
		for _, obj := range mutation.ObjData.GQLNodes {
			require.Len(t, obj.Fields, 1)
			field := obj.Fields[0]
			require.Len(t, field.FieldImports, 1)
			imp := field.FieldImports[0]
			imports[imp.Import] = imp.ImportPath
		}
	}
	assert.Equal(t, map[string]string{
		"InviteInputType":   "src/graphql/generated/mutations/invite_type",
		"InvitePayloadType": "src/graphql/generated/mutations/invite_type",
	}, imports)
}

func TestCustomQuery(t *testing.T) {
	m := map[string]string{
		"contact.ts": testhelper.GetCodeWithSchema(`
			import {EntSchema, StringType} from "{schema}";

			const Contact = new EntSchema({
				fields: {
					firstName: StringType(),
					lastName: StringType(),
				},
			});
			export default Contact;
		`),
	}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	schemaDir := filepath.Join(dirPath, "src", "graphql", "resolvers", "auth")
	require.NoError(t, os.MkdirAll(schemaDir, os.ModePerm))

	code := testhelper.GetCodeWithSchema(`
			import {gqlQuery} from "{graphql}";

			export class AuthResolver {
			  @gqlQuery({ 
					class: "AuthResolver",
					name: "emailAvailable", 
					type: Boolean, 
					async: true,
					args: [
						{
							name: "email",
							type:	'String',		
						},
					],
				})
			  async emailAvailable(email: string) {
					return false;
				}
		  }
		`)

	path := filepath.Join(schemaDir, "auth.ts")
	require.NoError(t, os.WriteFile(path, []byte(code), os.ModePerm))

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	require.Len(t, s.customData.Args, 0)
	require.Len(t, s.customData.Inputs, 0)
	require.Len(t, s.customData.Objects, 0)
	require.Len(t, s.customData.Fields, 0)
	require.Len(t, s.customData.Queries, 1)
	require.Len(t, s.customData.Mutations, 0)
	require.Len(t, s.customData.Classes, 1)
	require.Len(t, s.customData.Files, 1)
	validateDefaultCustomTypes(t, s.customData)

	item := s.customData.Queries[0]
	assert.Equal(t, item.Node, "AuthResolver")
	assert.Equal(t, item.GraphQLName, "emailAvailable")
	assert.Equal(t, item.FunctionName, "emailAvailable")
	assert.Equal(t, item.FieldType, AsyncFunction)

	require.Len(t, item.Args, 1)
	arg := item.Args[0]
	assert.Equal(t, arg.Name, "email")
	assert.Equal(t, arg.Type, "String")
	assert.Equal(t, arg.Nullable, NullableItem(""))
	assert.Equal(t, arg.List, false)
	assert.Equal(t, arg.IsContextArg, false)
	assert.Equal(t, arg.TSType, "string")

	require.Len(t, item.Results, 1)
	result := item.Results[0]
	assert.Equal(t, result.Name, "")
	assert.Equal(t, result.Type, "Boolean")
	assert.Equal(t, result.Nullable, NullableItem(""))
	assert.Equal(t, result.List, false)
	assert.Equal(t, result.IsContextArg, false)
	assert.Equal(t, result.TSType, "boolean")

	require.Len(t, s.customQueries, 1)
	require.Len(t, s.customMutations, 0)

	gqlNode := s.customQueries[0]
	assert.Len(t, gqlNode.connections, 0)
	assert.Len(t, gqlNode.ActionDependents, 0)
	assert.Equal(t, gqlNode.Field, &item)
	assert.True(t, strings.HasSuffix(gqlNode.FilePath, "src/graphql/generated/resolvers/email_available_query_type.ts"))

	objData := gqlNode.ObjData
	require.NotNil(t, objData)
	assert.Nil(t, objData.NodeData)
	assert.Equal(t, objData.Node, "AuthResolver")
	assert.Len(t, objData.Enums, 0)
	assert.Len(t, objData.GQLNodes, 0)

	fcfg := objData.FieldConfig
	require.NotNil(t, fcfg)

	assert.True(t, fcfg.Exported)
	assert.Equal(t, fcfg.Name, "EmailAvailableQueryType")
	assert.Equal(t, fcfg.Arg, "EmailAvailableArgs")
	assert.Equal(t, fcfg.ResolveMethodArg, "args")
	assert.Equal(t, fcfg.ReturnTypeHint, "")
	assert.Equal(t, fcfg.TypeImports, []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLBoolean"),
	})
	assert.Equal(t, fcfg.ArgImports, []*tsimport.ImportPath{
		{
			Import:     "AuthResolver",
			ImportPath: "src/graphql/resolvers/auth/auth",
		},
	})
	assert.Equal(t, fcfg.Args, []*fieldConfigArg{
		{
			Name: "email",
			Imports: []*tsimport.ImportPath{
				tsimport.NewGQLClassImportPath("GraphQLNonNull"),
				tsimport.NewGQLImportPath("GraphQLString"),
			},
		},
	})
	assert.Equal(t, fcfg.FunctionContents, []string{
		"const r = new AuthResolver();",
		"return r.emailAvailable(args.email);",
	})
}

func TestCustomGraphQLJSONPathAlsoLoadsDecorators(t *testing.T) {
	m := map[string]string{
		"contact_schema.ts": testhelper.GetCodeWithSchema(`
			import {EntSchema, StringType} from "{schema}";

			const ContactSchema = new EntSchema({
				fields: {
					firstName: StringType(),
					lastName: StringType(),
				},
			});
			export default ContactSchema;
		`),
	}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dirPath, "package.json"), []byte(`{"type":"commonjs"}`), os.ModePerm))
	snowtopDir := filepath.Join(dirPath, "node_modules", "@snowtop")
	require.NoError(t, os.MkdirAll(snowtopDir, os.ModePerm))
	require.NoError(t, os.Symlink(input.GetAbsoluteRootPathForTest(), filepath.Join(snowtopDir, "ent")))

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	tmpCfg := getConfig(t, dirPath)

	enumMap := map[string]string{
		"NODE": "node",
		"BUN":  "bun",
	}
	cd := CustomData{
		CustomTypes: map[string]*CustomType{
			"RuntimeKind": {
				Type:    "RuntimeKind",
				EnumMap: enumMap,
			},
		},
	}

	require.NoError(t, file.Write(
		&file.JSONFileWriter{
			PathToFile: filepath.Join(dirPath, "src/schema/custom_graphql.json"),
			Config:     tmpCfg,
			Data:       cd,
		},
	))

	require.NoError(t, file.Write(&file.YamlFileWriter{
		PathToFile: filepath.Join(dirPath, "ent.yml"),
		Config:     tmpCfg,
		Data: &codegen.ConfigurableConfig{
			CustomGraphQLJSONPath: "src/schema/custom_graphql.json",
		},
	}))

	resolverDir := filepath.Join(dirPath, "src", "graphql", "resolvers", "runtime")
	require.NoError(t, os.MkdirAll(resolverDir, os.ModePerm))
	code := testhelper.GetCodeWithSchema(`
		import {gqlQuery} from "@snowtop/ent/graphql";

		export class RuntimeResolver {
			@gqlQuery({
				class: "RuntimeResolver",
				name: "runtimeReady",
				type: Boolean,
				async: true,
			})
			async runtimeReady() {
				return true;
			}
		}
	`)
	require.NoError(t, os.WriteFile(filepath.Join(resolverDir, "runtime.ts"), []byte(code), os.ModePerm))
	runtimeOnlyCode := testhelper.GetCodeWithSchema(`
		import {EntNodeResolver} from "@snowtop/ent/graphql";

		throw new Error("runtime-only GraphQL resolver file should not be loaded");

		export const resolverType = EntNodeResolver;
	`)
	require.NoError(t, os.WriteFile(filepath.Join(resolverDir, "runtime_only.ts"), []byte(runtimeOnlyCode), os.ModePerm))

	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	validateDefaultCustomTypes(t, s.customData)
	enumTyp := s.customData.CustomTypes["RuntimeKind"]
	require.NotNil(t, enumTyp)
	require.Equal(t, enumMap, enumTyp.EnumMap)

	require.Len(t, s.customData.Queries, 1)
	require.Len(t, s.customData.Classes, 1)
	require.Len(t, s.customData.Files, 1)

	item := s.customData.Queries[0]
	assert.Equal(t, "RuntimeResolver", item.Node)
	assert.Equal(t, "runtimeReady", item.GraphQLName)
	assert.Equal(t, "runtimeReady", item.FunctionName)
	assert.Equal(t, AsyncFunction, item.FieldType)

	require.Len(t, s.customQueries, 1)
	gqlNode := s.customQueries[0]
	assert.Equal(t, gqlNode.Field, &item)
	assert.True(t, strings.HasSuffix(gqlNode.FilePath, "src/graphql/generated/resolvers/runtime_ready_query_type.ts"))
}

func TestCustomListQuery(t *testing.T) {
	m := map[string]string{}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	schemaDir := filepath.Join(dirPath, "src", "graphql", "resolvers", "auth")
	require.NoError(t, os.MkdirAll(schemaDir, os.ModePerm))

	code := testhelper.GetCodeWithSchema(`
			import {gqlQuery} from "{graphql}";

			export class AuthResolver {
			  @gqlQuery({ 
					class: 'AuthResolver',
					name: "emailsAvailable", 
					type: [Boolean],
					async: true, 
					args: [
						{
							name: 'emails',
							type: [String],
						},
					],
				})
			  async emailsAvailable(emails: string[]) {
					const arr = new Array(emails.length);
					return arr.fill(false);
				}
		  }
		`)

	path := filepath.Join(schemaDir, "auth.ts")
	require.NoError(t, os.WriteFile(path, []byte(code), os.ModePerm))

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	require.Len(t, s.customData.Args, 0)
	require.Len(t, s.customData.Inputs, 0)
	require.Len(t, s.customData.Objects, 0)
	require.Len(t, s.customData.Fields, 0)
	require.Len(t, s.customData.Queries, 1)
	require.Len(t, s.customData.Mutations, 0)
	require.Len(t, s.customData.Classes, 1)
	require.Len(t, s.customData.Files, 1)
	validateDefaultCustomTypes(t, s.customData)

	item := s.customData.Queries[0]
	assert.Equal(t, item.Node, "AuthResolver")
	assert.Equal(t, item.GraphQLName, "emailsAvailable")
	assert.Equal(t, item.FunctionName, "emailsAvailable")
	assert.Equal(t, item.FieldType, AsyncFunction)

	require.Len(t, item.Args, 1)
	arg := item.Args[0]
	assert.Equal(t, arg.Name, "emails")
	assert.Equal(t, arg.Type, "String")
	assert.Equal(t, arg.Nullable, NullableItem(""))
	assert.Equal(t, arg.List, true)
	assert.Equal(t, arg.IsContextArg, false)
	assert.Equal(t, arg.TSType, "string")

	require.Len(t, item.Results, 1)
	result := item.Results[0]
	assert.Equal(t, result.Name, "")
	assert.Equal(t, result.Type, "Boolean")
	assert.Equal(t, result.Nullable, NullableItem(""))
	assert.Equal(t, result.List, true)
	assert.Equal(t, result.IsContextArg, false)
	assert.Equal(t, result.TSType, "boolean")

	require.Len(t, s.customQueries, 1)
	require.Len(t, s.customMutations, 0)

	gqlNode := s.customQueries[0]
	assert.Len(t, gqlNode.connections, 0)
	assert.Len(t, gqlNode.ActionDependents, 0)
	assert.Equal(t, gqlNode.Field, &item)
	assert.True(t, strings.HasSuffix(gqlNode.FilePath, "src/graphql/generated/resolvers/emails_available_query_type.ts"))

	objData := gqlNode.ObjData
	require.NotNil(t, objData)
	assert.Nil(t, objData.NodeData)
	assert.Equal(t, objData.Node, "AuthResolver")
	assert.Len(t, objData.Enums, 0)
	assert.Len(t, objData.GQLNodes, 0)

	fcfg := objData.FieldConfig
	require.NotNil(t, fcfg)

	assert.True(t, fcfg.Exported)
	assert.Equal(t, fcfg.Name, "EmailsAvailableQueryType")
	assert.Equal(t, fcfg.Arg, "EmailsAvailableArgs")
	assert.Equal(t, fcfg.ResolveMethodArg, "args")
	assert.Equal(t, fcfg.ReturnTypeHint, "")
	assert.Equal(t, fcfg.TypeImports, []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLClassImportPath("GraphQLList"),
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLBoolean"),
	})
	assert.Equal(t, fcfg.ArgImports, []*tsimport.ImportPath{
		{
			Import:     "AuthResolver",
			ImportPath: "src/graphql/resolvers/auth/auth",
		},
	})
	assert.Equal(t, fcfg.Args, []*fieldConfigArg{
		{
			Name: "emails",
			Imports: []*tsimport.ImportPath{
				tsimport.NewGQLClassImportPath("GraphQLNonNull"),
				tsimport.NewGQLClassImportPath("GraphQLList"),
				tsimport.NewGQLClassImportPath("GraphQLNonNull"),
				tsimport.NewGQLImportPath("GraphQLString"),
			},
		},
	})
	assert.Equal(t, fcfg.FunctionContents, []string{
		"const r = new AuthResolver();",
		"return r.emailsAvailable(args.emails);",
	})
}

func TestCustomQueryReferencesExistingObject(t *testing.T) {
	m := map[string]string{
		"user.ts": testhelper.GetCodeWithSchema(`
			import {EntSchema, StringType} from "{schema}";

			const User = new EntSchema({
				fields: {
					firstName: StringType(),
					lastName: StringType(),
				},
			});
			export default User;
		`),
		"username.ts": testhelper.GetCodeWithSchema(`
			import {EntSchema, StringType, UUIDType} from "{schema}";

			const Username = new EntSchema({
				fields: {
					username: StringType({
						unique:true,
					}),
					userID: UUIDType({
						foreignKey: {schema: "User", column: "id"},
					}),
				},
			});
			export default Username;
		`),
	}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	schemaDir := filepath.Join(dirPath, "src", "graphql", "resolvers", "username")
	require.NoError(t, os.MkdirAll(schemaDir, os.ModePerm))

	code := testhelper.GetCodeWithSchema(`
			import {gqlQuery} from "{graphql}";

			export class UsernameResolver {
			  @gqlQuery({ 
					class: 'UsernameResolver',
					name: "username", 
					type: "User", 
					nullable:true,
					args: [
						{
							name: "username",
							type:	'String',
						}
					],
					async: true
				})
			  async username(username: string) {
					// not actually typed here so fine
					return null;
				}
		  }
		`)

	path := filepath.Join(schemaDir, "username.ts")
	require.NoError(t, os.WriteFile(path, []byte(code), os.ModePerm))

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	require.Len(t, s.customData.Args, 0)
	require.Len(t, s.customData.Inputs, 0)
	require.Len(t, s.customData.Objects, 0)
	require.Len(t, s.customData.Fields, 0)
	require.Len(t, s.customData.Queries, 1)
	require.Len(t, s.customData.Mutations, 0)
	require.Len(t, s.customData.Classes, 1)
	require.Len(t, s.customData.Files, 1)
	validateDefaultCustomTypes(t, s.customData)

	item := s.customData.Queries[0]
	assert.Equal(t, item.Node, "UsernameResolver")
	assert.Equal(t, item.GraphQLName, "username")
	assert.Equal(t, item.FunctionName, "username")
	assert.Equal(t, item.FieldType, AsyncFunction)

	require.Len(t, item.Args, 1)
	arg := item.Args[0]
	assert.Equal(t, arg.Name, "username")
	assert.Equal(t, arg.Type, "String")
	assert.Equal(t, arg.Nullable, NullableItem(""))
	assert.Equal(t, arg.List, false)
	assert.Equal(t, arg.IsContextArg, false)
	assert.Equal(t, arg.TSType, "string")

	require.Len(t, item.Results, 1)
	result := item.Results[0]
	assert.Equal(t, result.Name, "")
	assert.Equal(t, result.Type, "User")
	assert.Equal(t, result.Nullable, NullableTrue)
	assert.Equal(t, result.List, false)
	assert.Equal(t, result.IsContextArg, false)
	assert.Equal(t, result.TSType, "")

	require.Len(t, s.customQueries, 1)
	require.Len(t, s.customMutations, 0)

	gqlNode := s.customQueries[0]
	assert.Len(t, gqlNode.connections, 0)
	assert.Len(t, gqlNode.ActionDependents, 0)
	assert.Equal(t, gqlNode.Field, &item)
	assert.True(t, strings.HasSuffix(gqlNode.FilePath, "src/graphql/generated/resolvers/username_query_type.ts"))

	objData := gqlNode.ObjData
	require.NotNil(t, objData)
	assert.Nil(t, objData.NodeData)
	assert.Equal(t, objData.Node, "UsernameResolver")
	assert.Len(t, objData.Enums, 0)
	assert.Len(t, objData.GQLNodes, 0)

	fcfg := objData.FieldConfig
	require.NotNil(t, fcfg)

	assert.True(t, fcfg.Exported)
	assert.Equal(t, fcfg.Name, "UsernameQueryType")
	assert.Equal(t, fcfg.Arg, "UsernameArgs")
	assert.Equal(t, fcfg.ResolveMethodArg, "args")
	assert.Equal(t, fcfg.ReturnTypeHint, "")
	assert.Equal(t, fcfg.TypeImports, []*tsimport.ImportPath{
		{
			ImportPath: codepath.GetImportPathForInternalGQLFile(),
			Import:     "UserType",
		},
	})
	assert.Equal(t, fcfg.ArgImports, []*tsimport.ImportPath{
		{
			Import:     "UsernameResolver",
			ImportPath: "src/graphql/resolvers/username/username",
		},
	})
	assert.Equal(t, fcfg.Args, []*fieldConfigArg{
		{
			Name: "username",
			Imports: []*tsimport.ImportPath{
				tsimport.NewGQLClassImportPath("GraphQLNonNull"),
				tsimport.NewGQLImportPath("GraphQLString"),
			},
		},
	})
	assert.Equal(t, fcfg.FunctionContents, []string{
		"const r = new UsernameResolver();",
		"return r.username(args.username);",
	})
}

func TestCustomUploadType(t *testing.T) {
	m := map[string]string{}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	schemaDir := filepath.Join(dirPath, "src", "graphql", "mutations", "file")
	require.NoError(t, os.MkdirAll(schemaDir, os.ModePerm))

	code := testhelper.GetCodeWithSchema(`
			import {gqlMutation, gqlFileUpload} from "{graphql}";

			export class ProfilePicResolver {
			  @gqlMutation({ 
					class: 'ProfilePicResolver',
					name: "profilePicUpload", 
					type: Boolean,
					async: true,
					args: [
						{
							name: "file",
							type:	gqlFileUpload,
						},
					],
				})
				// TODO TS type
			  async profilePicUpload(file) {
					return true;
				}
		  }
		`)

	path := filepath.Join(schemaDir, "upload.ts")
	require.NoError(t, os.WriteFile(path, []byte(code), os.ModePerm))

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	require.Len(t, s.customData.Args, 0)
	require.Len(t, s.customData.Inputs, 0)
	require.Len(t, s.customData.Objects, 0)
	require.Len(t, s.customData.Fields, 0)
	require.Len(t, s.customData.Queries, 0)
	require.Len(t, s.customData.Mutations, 1)
	require.Len(t, s.customData.Classes, 1)
	require.Len(t, s.customData.Files, 1)

	item := s.customData.Mutations[0]
	assert.Equal(t, item.Node, "ProfilePicResolver")
	assert.Equal(t, item.GraphQLName, "profilePicUpload")
	assert.Equal(t, item.FunctionName, "profilePicUpload")
	assert.Equal(t, item.FieldType, AsyncFunction)

	require.Len(t, item.Args, 1)
	arg := item.Args[0]
	assert.Equal(t, arg.Name, "file")
	assert.Equal(t, arg.Type, "GraphQLUpload")
	assert.Equal(t, arg.Nullable, NullableItem(""))
	assert.Equal(t, arg.List, false)
	assert.Equal(t, arg.IsContextArg, false)
	assert.Equal(t, arg.TSType, "FileUpload")

	require.Len(t, item.Results, 1)
	result := item.Results[0]
	assert.Equal(t, result.Name, "")
	assert.Equal(t, result.Type, "Boolean")
	assert.Equal(t, result.Nullable, NullableItem(""))
	assert.Equal(t, result.List, false)
	assert.Equal(t, result.IsContextArg, false)
	assert.Equal(t, result.TSType, "boolean")

	require.Len(t, s.customQueries, 0)
	require.Len(t, s.customMutations, 1)

	gqlNode := s.customMutations[0]
	assert.Len(t, gqlNode.connections, 0)
	assert.Len(t, gqlNode.ActionDependents, 0)
	assert.Equal(t, gqlNode.Field, &item)
	assert.True(t, strings.HasSuffix(gqlNode.FilePath, "src/graphql/generated/mutations/profile_pic_upload_type.ts"))

	objData := gqlNode.ObjData
	require.NotNil(t, objData)
	assert.Nil(t, objData.NodeData)
	assert.Equal(t, objData.Node, "ProfilePicResolver")
	assert.Len(t, objData.Enums, 0)
	assert.Len(t, objData.GQLNodes, 0)

	fcfg := objData.FieldConfig
	require.NotNil(t, fcfg)

	assert.True(t, fcfg.Exported)
	assert.Equal(t, fcfg.Name, "ProfilePicUploadType")
	assert.Equal(t, fcfg.Arg, "ProfilePicUploadArgs")
	assert.Equal(t, fcfg.ResolveMethodArg, "args")
	assert.Equal(t, fcfg.ReturnTypeHint, "")
	assert.Equal(t, fcfg.TypeImports, []*tsimport.ImportPath{
		tsimport.NewGQLClassImportPath("GraphQLNonNull"),
		tsimport.NewGQLImportPath("GraphQLBoolean"),
	})
	assert.Equal(t, fcfg.ArgImports, []*tsimport.ImportPath{
		{
			Import:     "ProfilePicResolver",
			ImportPath: "src/graphql/mutations/file/upload",
		},
	})
	assert.Equal(t, fcfg.Args, []*fieldConfigArg{
		{
			Name: "file",
			Imports: []*tsimport.ImportPath{
				tsimport.NewGQLClassImportPath("GraphQLNonNull"),
				{
					Import:     "GraphQLUpload",
					ImportPath: "@snowtop/ent/graphql/upload",
				},
			},
		},
	})
	assert.Equal(t, fcfg.FunctionContents, []string{
		"const r = new ProfilePicResolver();",
		"return r.profilePicUpload(args.file);",
	})

	validateDefaultCustomTypes(t, s.customData)
	typ := s.customData.CustomTypes["GraphQLUpload"]

	assert.NotNil(t, typ)

	assert.Equal(t, typ.ImportPath, "@snowtop/ent/graphql/upload")
	assert.Equal(t, typ.Type, "GraphQLUpload")
	assert.Equal(t, typ.TSType, "FileUpload")
	assert.Equal(t, typ.TSImportPath, "@snowtop/ent/graphql/upload")
}

func TestCustomInputEnumType(t *testing.T) {
	m := map[string]string{
		"contact_schema.ts": testhelper.GetCodeWithSchema(`
			import {EntSchema, StringType} from "{schema}";

			const Contact = new EntSchema({
				fields: {
					firstName: StringType(),
					lastName: StringType(),
				},
			});
			export default Contact;
		`),
	}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	tmpCfg := getConfig(t, dirPath)

	enumMap := map[string]string{
		"C_PLUS_PLUS": "c++",
		"TYPESCRIPT":  "ts",
		"RUST":        "rust",
		"GO":          "go",
		"PYTHON":      "python",
	}
	cd := CustomData{
		CustomTypes: map[string]*CustomType{
			"LanguageInput": {
				Type:      "LanguageInput",
				EnumMap:   enumMap,
				InputType: true,
			},
		},
	}

	require.Nil(t, file.Write(
		&file.JSONFileWriter{
			PathToFile: filepath.Join(dirPath, "src/schema/custom_graphql.json"),
			Config:     tmpCfg,
			Data:       cd,
		},
	))

	require.Nil(t, file.Write(&file.YamlFileWriter{
		PathToFile: filepath.Join(dirPath, "ent.yml"),
		Config:     tmpCfg,
		Data: &codegen.ConfigurableConfig{
			CustomGraphQLJSONPath: "src/schema/custom_graphql.json",
		},
	}))

	// load config now which should be aware of ent.yml
	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	require.Len(t, s.customData.Args, 0)
	require.Len(t, s.customData.Inputs, 0)
	require.Len(t, s.customData.Objects, 0)
	require.Len(t, s.customData.Fields, 0)
	require.Len(t, s.customData.Queries, 0)
	require.Len(t, s.customData.Mutations, 0)
	require.Len(t, s.customData.Classes, 0)
	require.Len(t, s.customData.Files, 0)
	validateDefaultCustomTypes(t, s.customData)

	enumTyp := s.customData.CustomTypes["LanguageInput"]
	require.NotNil(t, enumTyp)
	require.Equal(t, enumTyp.EnumMap, enumMap)
	require.Equal(t, enumTyp.Type, "LanguageInput")
	require.Equal(t, enumTyp.TSType, "")

	require.Len(t, s.enums, 1)
	gqlEnum := s.enums["LanguageInputType"]
	require.NotNil(t, gqlEnum)
	require.Equal(t, gqlEnum.Type, "LanguageInputType")
	require.Equal(t, gqlEnum.Enum.Name, "LanguageInput")

	_, exp := enum.GetEnums(&enum.Input{
		EnumMap:            enumMap,
		DisableUnknownType: true,
	})
	require.Equal(t, exp.Values, gqlEnum.Enum.Values)

	require.True(t, strings.Contains(gqlEnum.FilePath, "src/graphql/generated/mutations/input"))
}

func TestCustomEnumType(t *testing.T) {
	m := map[string]string{
		"contact_schema.ts": testhelper.GetCodeWithSchema(`
			import {EntSchema, StringType} from "{schema}";

			const Contact = new EntSchema({
				fields: {
					firstName: StringType(),
					lastName: StringType(),
				},
			});
			export default Contact;
		`),
	}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	tmpCfg := getConfig(t, dirPath)

	enumMap := map[string]string{
		"C_PLUS_PLUS": "c++",
		"TYPESCRIPT":  "ts",
		"RUST":        "rust",
		"GO":          "go",
		"PYTHON":      "python",
	}
	cd := CustomData{
		CustomTypes: map[string]*CustomType{
			"Language": {
				Type:    "Language",
				EnumMap: enumMap,
			},
		},
	}

	require.Nil(t, file.Write(
		&file.JSONFileWriter{
			PathToFile: filepath.Join(dirPath, "src/schema/custom_graphql.json"),
			Config:     tmpCfg,
			Data:       cd,
		},
	))

	require.Nil(t, file.Write(&file.YamlFileWriter{
		PathToFile: filepath.Join(dirPath, "ent.yml"),
		Config:     tmpCfg,
		Data: &codegen.ConfigurableConfig{
			CustomGraphQLJSONPath: "src/schema/custom_graphql.json",
		},
	}))

	// load config now which should be aware of ent.yml
	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	require.Len(t, s.customData.Args, 0)
	require.Len(t, s.customData.Inputs, 0)
	require.Len(t, s.customData.Objects, 0)
	require.Len(t, s.customData.Fields, 0)
	require.Len(t, s.customData.Queries, 0)
	require.Len(t, s.customData.Mutations, 0)
	require.Len(t, s.customData.Classes, 0)
	require.Len(t, s.customData.Files, 0)
	validateDefaultCustomTypes(t, s.customData)

	enumTyp := s.customData.CustomTypes["Language"]
	require.NotNil(t, enumTyp)
	require.Equal(t, enumTyp.EnumMap, enumMap)
	require.Equal(t, enumTyp.Type, "Language")
	require.Equal(t, enumTyp.TSType, "")

	require.Len(t, s.enums, 1)
	gqlEnum := s.enums["LanguageType"]
	require.NotNil(t, gqlEnum)
	require.Equal(t, gqlEnum.Type, "LanguageType")
	require.Equal(t, gqlEnum.Enum.Name, "Language")

	_, exp := enum.GetEnums(&enum.Input{
		EnumMap:            enumMap,
		DisableUnknownType: true,
	})
	require.Equal(t, exp.Values, gqlEnum.Enum.Values)

	require.True(t, strings.HasSuffix(gqlEnum.FilePath, "src/graphql/generated/resolvers/enums_type.ts"))
}

func TestCustomStructType(t *testing.T) {
	m := map[string]string{
		"contact_schema.ts": testhelper.GetCodeWithSchema(`
			import {EntSchema, StringType} from "{schema}";

			const Contact = new EntSchema({
				fields: {
					firstName: StringType(),
					lastName: StringType(),
				},
			});
			export default Contact;
		`),
	}

	absPath, err := filepath.Abs(".")
	require.NoError(t, err)
	dirPath, err := os.MkdirTemp(absPath, "project")
	defer os.RemoveAll(dirPath)
	require.NoError(t, err)

	schema := testhelper.ParseSchemaForTest(t, m, testhelper.TempDir(dirPath))
	tmpCfg := getConfig(t, dirPath)

	structFields := []*input.Field{
		{
			Name: "finishedNux",
			Type: &input.FieldType{
				DBType: input.Boolean,
			},
			Nullable: true,
		},
		{
			Name: "enableNotifs",
			Type: &input.FieldType{
				DBType: input.Boolean,
			},
			Nullable: true,
		},
		{
			Name: "notifTypes",
			Type: &input.FieldType{
				DBType: input.List,
				ListElemType: &input.FieldType{
					Type:        "NotifType",
					GraphQLType: "NotifType",
					DBType:      input.StringEnum,
					Values:      []string{"MOBILE", "WEB", "EMAIL"},
				},
			},
			Nullable: true,
		},
	}

	cd := CustomData{
		CustomTypes: map[string]*CustomType{
			"UserPrefs": {
				Type:         "UserPrefs",
				StructFields: structFields,
			},
		},
	}

	require.Nil(t, file.Write(
		&file.JSONFileWriter{
			PathToFile: filepath.Join(dirPath, "src/schema/custom_graphql.json"),
			Config:     tmpCfg,
			Data:       cd,
		},
	))

	require.Nil(t, file.Write(&file.YamlFileWriter{
		PathToFile: filepath.Join(dirPath, "ent.yml"),
		Config:     tmpCfg,
		Data: &codegen.ConfigurableConfig{
			CustomGraphQLJSONPath: "src/schema/custom_graphql.json",
		},
	}))

	// load config now which should be aware of ent.yml
	processor := &codegen.Processor{
		Schema: schema,
		Config: getConfig(t, dirPath),
	}

	s, err := buildSchema(processor, true)
	require.NoError(t, err)

	require.Len(t, s.customData.Args, 0)
	require.Len(t, s.customData.Inputs, 0)
	require.Len(t, s.customData.Objects, 0)
	require.Len(t, s.customData.Fields, 0)
	require.Len(t, s.customData.Queries, 0)
	require.Len(t, s.customData.Mutations, 0)
	require.Len(t, s.customData.Classes, 0)
	require.Len(t, s.customData.Files, 0)
	validateDefaultCustomTypes(t, s.customData)

	structType := s.customData.CustomTypes["UserPrefs"]
	require.NotNil(t, structType)
	require.Equal(t, structType.StructFields, structFields)
	require.Equal(t, structType.Type, "UserPrefs")
	require.Equal(t, structType.TSType, "")

	require.Len(t, s.otherObjects, 1)
	typ := s.otherObjects["UserPrefs"]
	require.NotNil(t, typ)
	// require.Equal(t, typ., "LanguageType")
	// require.Equal(t, gqlEnum.Enum.Name, "Language")

	// _, exp := enum.GetEnums(&enum.Input{
	// 	EnumMap:            enumMap,
	// 	DisableUnknownType: true,
	// })
	// require.Equal(t, exp.Values, gqlEnum.Enum.Values)

	// TODO
	require.True(t, strings.Contains(typ.FilePath, "src/graphql/generated/resolvers/"))
}

func TestCustomStructUUIDFieldInfersNodeFromName(t *testing.T) {
	schema := testhelper.ParseSchemaForTest(
		t,
		map[string]string{
			"horse_schema.ts": testhelper.GetCodeWithSchema(`
				import {EntSchema, StringType} from "{schema}";

				const Horse = new EntSchema({
					fields: {
						name: StringType(),
					},
				});
				export default Horse;
			`),
			"hidden_horse_schema.ts": testhelper.GetCodeWithSchema(`
				import {EntSchema, StringType} from "{schema}";

				const HiddenHorse = new EntSchema({
					fields: {
						name: StringType(),
					},
					hideFromGraphQL: true,
				});
				export default HiddenHorse;
			`),
			"competition_event_schema.ts": testhelper.GetCodeWithSchema(`
				import {EntSchema, StringType, StructType, StructTypeAsList, UUIDType} from "{schema}";

				const CompetitionEvent = new EntSchema({
					fields: {
						horses: StructTypeAsList({
							tsType: "CompetitionEventHorseEntry",
							fields: {
								horseId: UUIDType({nullable: true}),
								horseName: StringType({nullable: true}),
							},
						}),
						rawHorseReference: StructType({
							tsType: "RawHorseReference",
							fields: {
								horseId: UUIDType({disableBase64Encode: true}),
							},
						}),
						horseLabel: StructType({
							tsType: "HorseLabel",
							fields: {
								horseId: UUIDType({nullable: true}),
								horse: StringType(),
								hiddenHorseId: UUIDType({nullable: true}),
							},
						}),
					},
				});
				export default CompetitionEvent;
			`),
		},
	)

	processor, err := codegen.NewTestCodegenProcessor(
		"src/schema",
		schema,
		&codegen.CodegenConfig{DisableGraphQLRoot: true},
	)
	require.NoError(t, err)

	ci := schema.CustomInterfaces["CompetitionEventHorseEntry"]
	require.NotNil(t, ci)

	obj, err := buildCustomInterfaceNode(processor, ci, &customInterfaceInfo{
		name: ci.GQLName,
	})
	require.NoError(t, err)
	require.Len(t, obj.Fields, 2)

	horseField := obj.Fields[0]
	assert.Equal(t, "horse", horseField.Name)
	assert.Equal(t, "HorseType", horseField.FieldType())
	assert.True(t, horseField.HasResolveFunction)
	assert.Equal(t, []string{
		"if (obj.horseId === null || obj.horseId === undefined)	{ return null;}",
		"return Horse.load(context.getViewer(), obj.horseId);",
	}, horseField.FunctionContents)
	require.Len(t, horseField.ExtraImports, 1)
	assert.Equal(t, "Horse", horseField.ExtraImports[0].Import)

	horseNameField := obj.Fields[1]
	assert.Equal(t, "horseName", horseNameField.Name)
	assert.False(t, horseNameField.HasResolveFunction)

	rawCI := schema.CustomInterfaces["RawHorseReference"]
	require.NotNil(t, rawCI)

	rawObj, err := buildCustomInterfaceNode(processor, rawCI, &customInterfaceInfo{
		name: rawCI.GQLName,
	})
	require.NoError(t, err)
	require.Len(t, rawObj.Fields, 1)

	rawHorseIDField := rawObj.Fields[0]
	assert.Equal(t, "horseId", rawHorseIDField.Name)
	assert.Equal(t, "new GraphQLNonNull(GraphQLID)", rawHorseIDField.FieldType())
	assert.False(t, rawHorseIDField.HasResolveFunction)

	labelCI := schema.CustomInterfaces["HorseLabel"]
	require.NotNil(t, labelCI)

	labelObj, err := buildCustomInterfaceNode(processor, labelCI, &customInterfaceInfo{
		name: labelCI.GQLName,
	})
	require.NoError(t, err)
	require.Len(t, labelObj.Fields, 3)
	assert.Equal(t, "horseId", labelObj.Fields[0].Name)
	assert.Equal(t, "GraphQLID", labelObj.Fields[0].FieldType())
	assert.False(t, labelObj.Fields[0].HasResolveFunction)
	assert.Equal(t, "horse", labelObj.Fields[1].Name)
	assert.Equal(t, "hiddenHorseId", labelObj.Fields[2].Name)
	assert.Equal(t, "GraphQLID", labelObj.Fields[2].FieldType())
	assert.False(t, labelObj.Fields[2].HasResolveFunction)

	rawIDProcessor, err := codegen.NewTestCodegenProcessor(
		"src/schema",
		schema,
		&codegen.CodegenConfig{
			DisableGraphQLRoot:    true,
			DisableBase64Encoding: true,
		},
	)
	require.NoError(t, err)

	rawIDObj, err := buildCustomInterfaceNode(rawIDProcessor, ci, &customInterfaceInfo{
		name: ci.GQLName,
	})
	require.NoError(t, err)
	require.Len(t, rawIDObj.Fields, 2)
	assert.Equal(t, "horseId", rawIDObj.Fields[0].Name)
	assert.Equal(t, "GraphQLID", rawIDObj.Fields[0].FieldType())
	assert.False(t, rawIDObj.Fields[0].HasResolveFunction)
}

func TestCustomStructUUIDFieldInferenceAvoidsExplicitEdgeNameCollision(t *testing.T) {
	schema := testhelper.ParseSchemaForTest(
		t,
		map[string]string{
			"sheep_schema.ts": testhelper.GetCodeWithSchema(`
				import {EntSchema, StringType} from "{schema}";

				const Sheep = new EntSchema({
					fields: {
						name: StringType(),
					},
				});
				export default Sheep;
			`),
			"farm_schema.ts": testhelper.GetCodeWithSchema(`
				import {EntSchema, StructType, UUIDListType, UUIDType} from "{schema}";

				const Farm = new EntSchema({
					fields: {
						animals: StructType({
							tsType: "FarmAnimals",
							fields: {
								sheepId: UUIDType({nullable: true}),
								sheepIds: UUIDListType({
									fieldEdge: {
										schema: "Sheep",
									},
								}),
							},
						}),
					},
				});
				export default Farm;
			`),
		},
	)

	processor, err := codegen.NewTestCodegenProcessor(
		"src/schema",
		schema,
		&codegen.CodegenConfig{DisableGraphQLRoot: true},
	)
	require.NoError(t, err)

	ci := schema.CustomInterfaces["FarmAnimals"]
	require.NotNil(t, ci)

	obj, err := buildCustomInterfaceNode(processor, ci, &customInterfaceInfo{
		name: ci.GQLName,
	})
	require.NoError(t, err)
	require.Len(t, obj.Fields, 2)
	assert.Equal(t, "sheepId", obj.Fields[0].Name)
	assert.Equal(t, "GraphQLID", obj.Fields[0].FieldType())
	assert.False(t, obj.Fields[0].HasResolveFunction)
	assert.Equal(t, "sheep", obj.Fields[1].Name)
	assert.True(t, obj.Fields[1].HasResolveFunction)
}

func TestCustomResolverContext(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "src/schema"), 0755))
	processor := &codegen.Processor{Config: getConfig(t, dir)}
	// Match the metadata emitted by gqlContextType(). It injects an argument
	// into the method call, but exposes no argument in the GraphQL schema.
	method := CustomField{
		Node: "Profile", GraphQLName: "profileName", FunctionName: "nameForViewer",
		FieldType: Function,
		Args:      []CustomItem{{Name: "context", Type: "Context", IsContextArg: true}},
		Results:   []CustomItem{{Type: "String"}},
	}
	inline := CustomField{
		GraphQLName: "isLoggedIn", FunctionContents: "return context.getViewer().viewerID != null;",
		Results: []CustomItem{{Type: "Boolean"}},
	}
	cd := &CustomData{
		Queries: []CustomField{inline, method},
		Classes: map[string]*CustomClassInfo{
			"Profile": {Name: "Profile", Exported: true, Path: filepath.Join(dir, "src/graphql/profile.ts")},
		},
	}
	s := &gqlSchema{customData: cd}
	require.NoError(t, processCustomQueries(processor, cd, s))
	require.Len(t, s.customQueries, 2)
	for _, node := range s.customQueries {
		require.NoError(t, writeFile(processor, node))
		b, err := os.ReadFile(node.FilePath)
		require.NoError(t, err)
		src := string(b)
		assert.NotContains(t, src, "RequestContext")
		assert.Regexp(t, `GraphQLFieldConfig<\s*undefined,\s*Context<Viewer>`, src)
		assert.Regexp(t, `context:\s*Context<Viewer>`, src)
		assert.Empty(t, node.ObjData.FieldConfig.Args)
		if node.Field.GraphQLName == inline.GraphQLName {
			assert.Contains(t, src, inline.FunctionContents)
		} else {
			assert.Contains(t, src, "return r.nameForViewer(context);")
		}
	}

	// The same method on an object must not narrow the entire field map.
	field, err := getCustomGQLField(processor, cd, method, s, "obj")
	require.NoError(t, err)
	obj := newObjectType(&objectType{
		Type: "ProfileType", Node: "Profile", GQLType: "GraphQLObjectType", TSType: "Profile",
		Fields:  []*fieldType{field},
		Imports: []*tsimport.ImportPath{{ImportPath: "src/graphql/profile", Import: "Profile"}},
	})
	path := filepath.Join(dir, "profile_type.ts")
	require.NoError(t, writeFile(processor, &gqlNode{
		FilePath: path,
		ObjData:  &gqlobjectData{Package: processor.Config.GetImportPackage(), GQLNodes: []*objectType{obj}},
	}))
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	assert.NotContains(t, string(b), "RequestContext")
	assert.Regexp(t, `GraphQLFieldConfigMap<Profile,\s*Context<Viewer>>`, string(b))
	assert.Regexp(t, `context:\s*Context<Viewer>`, string(b))
	assert.Contains(t, string(b), "return obj.nameForViewer(context);")
}

func TestCustomResolverContextFieldMaps(t *testing.T) {
	dir := t.TempDir()
	processor := &codegen.Processor{Config: getConfig(t, dir)}
	for _, name := range []string{"Query", "Mutation"} {
		path := filepath.Join(dir, name+".ts")
		require.NoError(t, writeRootDataFile(processor, &gqlRootData{
			Node: name, Type: name + "Type", FilePath: path,
			RootFields: []rootField{{Name: "profile", Type: "ProfileField", ImportPath: "./profile"}},
		}))
		b, err := os.ReadFile(path)
		require.NoError(t, err)
		assert.Regexp(t, `GraphQLFieldConfigMap<undefined,\s*Context<Viewer>>`, string(b))
	}

	path := filepath.Join(dir, "named.ts")
	obj := newObjectType(&objectType{
		Type: "NamedType", Node: "Named", GQLType: "GraphQLInterfaceType",
		Fields: []*fieldType{{Name: "name", FieldImports: []*tsimport.ImportPath{tsimport.NewGQLImportPath("GraphQLString")}}},
	})
	require.NoError(t, writeFile(processor, &gqlNode{
		FilePath: path,
		ObjData:  &gqlobjectData{Package: processor.Config.GetImportPackage(), GQLNodes: []*objectType{obj}},
	}))
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	assert.Regexp(t, `GraphQLFieldConfigMap<unknown,\s*Context<Viewer>>`, string(b))
}

func TestCustomConnectionResolverContext(t *testing.T) {
	cfg := getConfig(t, t.TempDir())
	processor := &codegen.Processor{Config: cfg}
	node := &schema.NodeData{}
	node.Node = "Account"
	data := []byte(`{
		"gqlName":"customTodos","functionName":"customTodos","fieldType":"FUNCTION",
		"args":[{"name":"context","type":"Context","isContextArg":true},{"name":"completed","type":"Boolean"}],
		"results":[{"type":"Todo","connection":true}]
	}`)
	for _, source := range []string{"fresh metadata", "saved custom schema"} {
		var field CustomField
		require.NoError(t, json.Unmarshal(data, &field))
		require.True(t, field.Connection)
		obj := newObjectType(&objectType{})
		edge := getGQLEdge(cfg, field, node.Node)
		require.NoError(t, addConnection(processor, node, edge, obj, &field, nil))
		require.Len(t, obj.Fields, 1)
		resolver := obj.Fields[0]
		assert.Contains(t, resolver.FunctionContents[0], "obj.customTodos(context, args.completed)", source)
		var args []string
		for _, arg := range resolver.Args {
			args = append(args, arg.Name)
		}
		assert.Equal(t, []string{"completed", "first", "after", "last", "before"}, args, source)
		var err error
		data, err = json.Marshal(field)
		require.NoError(t, err)
	}
}
