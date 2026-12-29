import * as path from "path";
import { readProjectConfig } from "./project_loader";
import { writeJSONToStdout } from "./stdout";

// tsent needs the target before launching the schema and GraphQL scripts.
// Keep all other declarations in the schema reader.
async function main() {
  const { runtime, postgresDriver } =
    (await readProjectConfig(path.resolve("src/schema"))) ?? {};
  await writeJSONToStdout({ runtime, postgresDriver });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
