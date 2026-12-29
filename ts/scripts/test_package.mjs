// Run from ts/ after prepare-code. Install the tarball below the existing
// dependencies so the check is offline and exercises the files npm ships.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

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
  writeFileSync(join(app, "package.json"), '{"private":true}');
  copyFileSync("scripts/package_consumer.mjs", join(app, "consumer.mjs"));
  const runtime = process.argv.includes("--bun") ? "bun" : process.execPath;
  execFileSync(runtime, ["consumer.mjs"], { cwd: app, stdio: "inherit" });
} finally {
  rmSync(app, { recursive: true, force: true });
}
