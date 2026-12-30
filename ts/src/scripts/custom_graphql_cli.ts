#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "./parse_args";

// tsx reads tsconfig before custom_graphql starts. Keep relative CLI options
// relative to the caller but load the target application's path mappings.
const args = process.argv.slice(2);
const { path: src } = parseArgs(args);
const env = { ...process.env };
if (typeof src === "string" && !env.TSX_TSCONFIG_PATH) {
  for (const name of ["tsconfig.json", "tsconfig.build.json"]) {
    const tsconfig = resolve(src, "..", name);
    if (existsSync(tsconfig)) {
      env.TSX_TSCONFIG_PATH = tsconfig;
      break;
    }
  }
}

// The standalone npm binary needs the same Node startup options that tsent
// passes when it invokes custom_graphql.js directly.
const { error, status } = spawnSync(
  process.execPath,
  [
    "--conditions=development",
    "--import",
    require.resolve("./register_tsx.mjs"),
    require.resolve("./custom_graphql"),
    ...args,
  ],
  { stdio: "inherit", env },
);
if (error) {
  throw error;
}
process.exitCode = status ?? 1;
