module.exports = {
  testEnvironment: "node",
  transform: {
    "^.+\\.tsx?$": "<rootDir>/../../jest-transform.cjs",
  },
  testRegex: "(/tests/.*|(\\.|/)(test|spec))\\.(tsx?)$",
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json", "node"],
};
