module.exports = {
  testEnvironment: "node",
  transform: {
    "^.+\\.tsx?$": "<rootDir>/../../jest-transform.cjs",
  },
  testRegex: "(/tests/.*|(\\.|/)(test|spec))\\.(tsx?)$",
  setupFilesAfterEnv: ["jest-expect-message"],
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json", "node"],
};
