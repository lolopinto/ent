const path = require("path");

module.exports = {
  transform: {
    "^.+\\.tsx?$": path.resolve(
      process.env.ENT_CODEGEN_MATRIX_ENT_SRC,
      "../jest-transform.cjs",
    ),
  },
  testEnvironment: "node",
  testMatch: ["<rootDir>/src/**/*.test.ts"],
  moduleNameMapper: {
    "^src/(.*)$": "<rootDir>/src/$1",
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
};
