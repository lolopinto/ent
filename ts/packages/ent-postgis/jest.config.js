module.exports = {
  testEnvironment: "node",
  transform: {
    "^.+\\.tsx?$": "<rootDir>/../../jest-transform.cjs",
  },
  testRegex: "(/tests/.*|(\\.|/)(test|spec))\\.(tsx?)$",
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json", "node"],
  moduleNameMapper: {
    "^@snowtop/ent$": "<rootDir>/../../src/index.ts",
    "^@snowtop/ent/(.*)$": "<rootDir>/../../src/$1",
  },
};
