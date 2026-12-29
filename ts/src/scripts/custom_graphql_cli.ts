#!/usr/bin/env node

import { spawnSync } from "node:child_process";

// The standalone npm binary needs the same Node startup options that tsent
// passes when it invokes custom_graphql.js directly.
const { error, status } = spawnSync(
  process.execPath,
  [
    "--conditions=development",
    "--import",
    require.resolve("./register_tsx.mjs"),
    require.resolve("./custom_graphql"),
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" },
);
if (error) {
  throw error;
}
process.exitCode = status ?? 1;
