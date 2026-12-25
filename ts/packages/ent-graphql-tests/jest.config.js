module.exports = {
  preset: "ts-jest",
  // Test the local upload scalar and middleware with this package's GraphQL instance.
  moduleNameMapper: {
    "^@snowtop/ent/graphql/upload$": "<rootDir>/../../src/graphql/upload.ts",
    "^graphql$": "<rootDir>/node_modules/graphql",
  },
  testEnvironment: "node",
  transform: {
    "^.+\\.tsx?$": "ts-jest",
  },
  testRegex: "(/tests/.*|(\\.|/)(test|spec))\\.(tsx?)$",
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json", "node"],
  setupFilesAfterEnv: ["jest-expect-message"],
};
