module.exports = {
  // The upload module lives outside this package. Keep Jest on the helper's dependencies even in a standalone install.
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
    "^@snowtop/ent/graphql/upload$": "<rootDir>/../../src/graphql/upload.ts",
    "^@fastify/busboy$": "<rootDir>/node_modules/@fastify/busboy",
    "^graphql$": "<rootDir>/node_modules/graphql",
  },
  testEnvironment: "node",
  transform: {
    "^.+\\.tsx?$": "<rootDir>/../../jest-transform.cjs",
  },
  testRegex: "(/tests/.*|(\\.|/)(test|spec))\\.(tsx?)$",
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json", "node"],
  setupFilesAfterEnv: ["jest-expect-message"],
};
