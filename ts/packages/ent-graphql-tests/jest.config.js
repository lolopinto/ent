module.exports = {
  preset: "ts-jest",
  // The upload module lives outside this package. Keep both Jest and
  // TypeScript on the helper's dependencies even in a standalone install.
  moduleNameMapper: {
    "^@snowtop/ent/graphql/upload$": "<rootDir>/../../src/graphql/upload.ts",
    "^@fastify/busboy$": "<rootDir>/node_modules/@fastify/busboy",
    "^graphql$": "<rootDir>/node_modules/graphql",
  },
  testEnvironment: "node",
  transform: {
    "^.+\\.tsx?$": ["ts-jest", {
      tsconfig: { baseUrl: __dirname + "/node_modules" },
    }],
  },
  testRegex: "(/tests/.*|(\\.|/)(test|spec))\\.(tsx?)$",
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json", "node"],
  setupFilesAfterEnv: ["jest-expect-message"],
};
