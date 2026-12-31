module.exports = {
  testEnvironment: "node",
  transform: {
    "^.+\\.tsx?$": "<rootDir>/../../ts/jest-transform.cjs",
  },
  testRegex: "(/tests/.*|(\\.|/)(test|spec))\\.(tsx?)$",
  rootDir: ".",
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
    "^@snowtop/ent$": "<rootDir>/../../ts/src/index.ts",
    "^@snowtop/ent/(.*)$": "<rootDir>/../../ts/src/$1",
    "^@snowtop/ent-postgis$":
      "<rootDir>/../../ts/packages/ent-postgis/src/postgis.ts"
  },
  setupFilesAfterEnv: ["jest-expect-message", "./src/testsetup/setup.ts"],
  testPathIgnorePatterns: ["dist"],
  transformIgnorePatterns: ["<rootDir>/node_modules/"]
};
