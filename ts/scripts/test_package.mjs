// Run from ts/ after prepare-code. Install the tarball below the existing
// dependencies so the check is offline and exercises the files npm ships.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  renameSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const app = mkdtempSync(".package-test-");
try {
  const name = execFileSync(
    "npm",
    ["pack", "./dist", "--silent", "--pack-destination", app],
    { encoding: "utf8" },
  ).trim();
  const dest = join(app, "node_modules/@snowtop/ent");
  mkdirSync(dest, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    join(app, name),
    "-C",
    dest,
    "--strip-components=1",
  ]);
  const pkg = JSON.parse(readFileSync(join(dest, "package.json"), "utf8"));
  // File subpaths use the wildcard. Directory imports need explicit entries
  // because Node doesn't search for index.js through an exports wildcard.
  for (const filename of readdirSync(dest, { recursive: true })) {
    const name = filename.replaceAll("\\", "/");
    if (name.endsWith("/index.js")) {
      const key = "./" + name.slice(0, -"/index.js".length);
      assert.equal(
        pkg.exports[key],
        "./" + name,
        `Add ${key} to ts/package.json exports`,
      );
    }
  }
  assert.equal(pkg.bin["ent-custom-compiler"], undefined);
  // The parent node_modules also contains devDependencies, which can hide
  // missing types when checking the public declarations with strict enabled.
  for (const name of ["@types/pg", "@types/luxon"]) {
    assert(pkg.dependencies[name], "Missing declaration dependency " + name);
  }
  assert(!existsSync(join(dest, "scripts/custom_compiler.js")));
  assert(existsSync(join(dest, "scripts/register_tsx.mjs")));
  writeFileSync(join(app, "package.json"), '{"private":true}');
  if (!process.argv.includes("--bun")) {
    // The npm binary also runs without tsent supplying any Node flags.
    const src = resolve(app, "src");
    mkdirSync(join(src, "graphql/resolvers"), { recursive: true });
    writeFileSync(join(app, "package.json"), '{"type":"module"}');
    writeFileSync(
      join(app, "tsconfig.json"),
      '{"compilerOptions":{"outDir":"dist","module":"NodeNext","target":"ES2022","types":["node"]},"include":["src/**/*"]}',
    );
    writeFileSync(
      join(src, "ready.ts"),
      'import "@snowtop/ent/core/date"; export const ready = await Promise.resolve("isReady");',
    );
    writeFileSync(
      join(src, "graphql/resolvers/resolver.ts"),
      `import { gqlQuery } from "@snowtop/ent/graphql";
       import { ready } from "src/ready";
       export class Resolver {
         @gqlQuery({ class: "Resolver", name: ready, type: Boolean })
         isReady(): boolean { return true; }
       }`,
    );
    // The existing synchronous Node API remains usable without a compiler client.
    execFileSync(
      process.execPath,
      [
        "-e",
        `
      const assert = require("node:assert/strict");
      const { parseCustomImports } = require("@snowtop/ent/imports");
      const info = parseCustomImports(require("node:path").resolve("src"), []).getInfoForClass("Resolver");
      assert.equal(info.class.exported, true);
      assert.equal(info.file.imports.get("gqlQuery").importPath, "@snowtop/ent/graphql");
    `,
      ],
      { cwd: app },
    );
    // Run the shipped migration, then load its output via the npm binary.
    execFileSync(
      process.execPath,
      [resolve(dest, "scripts/migrate_imports.js")],
      { cwd: app },
    );
    assert.match(
      readFileSync(join(src, "graphql/resolvers/resolver.ts"), "utf8"),
      /"#src\/ready"/,
    );
    // An unrelated caller's tsconfig must not override the target app.
    const caller = resolve(app, "caller");
    mkdirSync(caller);
    writeFileSync(
      join(caller, "tsconfig.json"),
      '{"compilerOptions":{"paths":{"#src/*":["./*"]}}}',
    );
    writeFileSync(
      join(caller, "ready.ts"),
      'export const ready = "wrongProject";',
    );
    writeFileSync(
      join(app, "dynamic.ts"),
      `import { ready } from "#src/ready";
       console.log(JSON.stringify({customTypes:{Ready:{type:"Ready",tsType:ready}}}));`,
    );
    function checkCapture() {
      const result = execFileSync(
        process.execPath,
        [
          resolve(dest, pkg.bin["ent-custom-graphql"]),
          "--path",
          "../src",
          "--files",
          "src/graphql/resolvers/resolver.ts",
          "--dynamic_path",
          "../dynamic.ts",
        ],
        { cwd: caller, input: "", encoding: "utf8" },
      );
      const metadata = JSON.parse(result);
      assert.equal(metadata.queries[0].gqlName, "isReady");
      assert.equal(metadata.customTypes.Ready.tsType, "isReady");
    }
    checkCapture();
    renameSync(join(app, "tsconfig.json"), join(app, "tsconfig.build.json"));
    checkCapture();
    // Compile the migrated project before any dist files exist. NodeNext must
    // resolve #src/ready back to its source without an ambiguous root (TS2210).
    execFileSync(
      process.execPath,
      [resolve("node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"],
      { cwd: app, stdio: "inherit" },
    );
    execFileSync(
      process.execPath,
      [resolve(app, "dist/graphql/resolvers/resolver.js")],
      { cwd: app, stdio: "inherit" },
    );
  }
  copyFileSync("scripts/package_consumer.mjs", join(app, "consumer.mjs"));
  const runtime = process.argv.includes("--bun") ? "bun" : process.execPath;
  execFileSync(runtime, ["consumer.mjs"], { cwd: app, stdio: "inherit" });
} finally {
  rmSync(app, { recursive: true, force: true });
}
