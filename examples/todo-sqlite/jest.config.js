module.exports = {
  transform: {
    "^.+\\.tsx?$": "<rootDir>/../../ts/jest-transform.cjs",
  },
  testEnvironment: "node",
  testRegex: "(/tests/.*|(\\.|/)(test|spec))\\.(tsx?)$",
  rootDir: ".",
  moduleNameMapper: {
    "^#src/(.*)$": "<rootDir>/src/$1",
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
  setupFilesAfterEnv: [
    "jest-expect-message",
    "jest-date-mock",
    "./src/testsetup/setup.ts",
  ],
  testPathIgnorePatterns: ["dist"],
  transformIgnorePatterns: ["<rootDir>/node_modules/"],
};
