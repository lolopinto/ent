module.exports = {
  src: "./src",
  schema: "../backend/src/graphql/generated/schema.gql",
  language: "typescript",
  useImportTypeSyntax: true,
  customScalarTypes: { Upload: "File" },
  artifactDirectory: "./src/__generated__",
};
