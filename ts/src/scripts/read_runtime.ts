import * as path from "path";
import { readEntConfig } from "../parse_schema/config";
import { writeJSONToStdout } from "./stdout";

// tsent needs the target before launching the schema and GraphQL scripts.
// Keep all other declarations in the schema reader.
const { runtime, postgresDriver } =
  readEntConfig(path.resolve("src/schema")) ?? {};
writeJSONToStdout({ runtime, postgresDriver }).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
