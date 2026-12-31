import { spawn, spawnSync } from "child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import * as path from "path";

describe("custom_graphql script", () => {
  test("exits after writing output when an imported module leaves an active handle", async () => {
    const fixtureRoot = await mkdtemp(
      path.join(tmpdir(), "ent-custom-graphql-"),
    );
    const sourcePath = path.join(fixtureRoot, "src");
    await mkdir(sourcePath);
    await writeFile(
      path.join(sourcePath, "active_handle.js"),
      "setInterval(() => {}, 1000);\n",
    );

    try {
      const result = await new Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
        timedOut: boolean;
      }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--conditions=development",
            "--import",
            path.join(__dirname, "register_tsx.mjs"),
            path.join(__dirname, "custom_graphql.ts"),
            "--path",
            sourcePath,
            "--files",
            "src/active_handle.js",
          ],
          {
            cwd: path.resolve(__dirname, "../.."),
            env: {
              ...process.env,
              GRAPHQL_PATH: path.join(__dirname, "../graphql"),
              LOCAL_SCRIPT_PATH: "1",
            },
          },
        );
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString();
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", (code) => {
          clearTimeout(timeout);
          resolve({ code, stdout, stderr, timedOut });
        });
        child.stdin.end();

        const timeout = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, 3000);
      });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(() => JSON.parse(result.stdout)).not.toThrow();
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  }, 10000);
});

test("the project loader captures .js decorator imports and runs dynamic TS without a global CLI", async () => {
  const caller = await mkdtemp(path.join(tmpdir(), "ent-decorators-"));
  const root = path.join(caller, "app");
  const src = path.join(root, "src");
  try {
    // The invoking directory can have its own unrelated src tree.
    await mkdir(path.join(caller, "src"));
    await writeFile(
      path.join(caller, "src/slug.ts"),
      'throw new Error("wrong application")',
    );
    const resolvers = path.join(src, "graphql/resolvers");
    await mkdir(resolvers, { recursive: true });
    await mkdir(path.join(src, "slug"));
    await writeFile(
      path.join(src, "slug/index.ts"),
      'throw new Error("captured the directory instead of slug.ts")',
    );
    await mkdir(path.join(root, "node_modules/@snowtop"), { recursive: true });
    await symlink(
      path.resolve(__dirname, ".."),
      path.join(root, "node_modules/@snowtop/ent"),
    );
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        type: "module",
        imports: {
          "#src/*": { development: "./src/*.ts", default: "./dist/*.js" },
        },
      }),
    );
    await writeFile(
      path.join(root, "custom.json"),
      JSON.stringify({
        customTypes: {
          AbsoluteSlug: {
            type: "AbsoluteSlug",
            importPath: path.join(src, "slug"),
          },
        },
      }),
    );
    await writeFile(
      path.join(src, "slug.ts"),
      `import { GraphQLScalarType } from "graphql";
       export const Slug = new GraphQLScalarType({
         name: "Slug", description: await Promise.resolve("A slug")
       });
       export const AbsoluteSlug = new GraphQLScalarType({name: "AbsoluteSlug"});`,
    );
    await symlink(
      path.dirname(require.resolve("graphql/package.json")),
      path.join(root, "node_modules/graphql"),
    );
    await writeFile(
      path.join(root, "dynamic.ts"),
      'import { data } from "#src/data"; console.log(JSON.stringify(data));',
    );
    await writeFile(
      path.join(src, "data.ts"),
      `export const data: object = {
        customTypes: { Slug: { type: "Slug", importPath: "#src/slug" } },
      };`,
    );
    // A type-only reference must never make discovery execute the module.
    await writeFile(
      path.join(resolvers, "types.ts"),
      `import type { gqlQuery } from "@snowtop/ent/graphql";
       import { type gqlField } from "@snowtop/ent/graphql";
       throw new Error("type-only module executed");`,
    );
    await writeFile(
      path.join(resolvers, "ready.ts"),
      `
      import { gqlQuery } from "@snowtop/ent/graphql/graphql.js";
      await Promise.resolve();
      export class Resolver {
        @gqlQuery({class: "Resolver", name: "ready", type: Boolean})
        ready(): boolean { return true; }
      }
    `,
    );
    const result = spawnSync(
      process.execPath,
      [
        "--conditions=development",
        "--import",
        path.join(__dirname, "register_tsx.mjs"),
        path.join(__dirname, "custom_graphql.ts"),
        "--path",
        src,
        "--json_path",
        path.join(root, "custom.json"),
        "--dynamic_path",
        path.join(root, "dynamic.ts"),
      ],
      {
        cwd: caller,
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          PATH: "",
          LOCAL_SCRIPT_PATH: "true",
          ENT_RUNTIME: "node",
        },
      },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.queries).toMatchObject([{ gqlName: "ready" }]);
    expect(output.customTypes.AbsoluteSlug.scalarInfo.name).toBe(
      "AbsoluteSlug",
    );
    expect(output.customTypes.Slug.scalarInfo).toMatchObject({
      name: "Slug",
      description: "A slug",
    });
  } finally {
    await rm(caller, { recursive: true, force: true });
  }
}, 20000);
