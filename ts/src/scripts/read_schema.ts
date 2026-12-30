import * as glob from "glob";
import * as path from "path";
const { parseArgs } = require("./parse_args");
import { projectLoader, readProjectConfig } from "./project_loader";
import { parseSchema } from "../parse_schema/parse";
import { getCustomInfo } from "../tsc/custom_info";
import { GlobalSchema } from "../schema/schema";
import { toClassName } from "../names/names";
import { writeJSONToStdout } from "./stdout";

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!options.path) {
    throw new Error("path required");
  }

  const config = await readProjectConfig(options.path);
  const customInfo = getCustomInfo();
  const globalSchemaPath = customInfo.globalSchemaPath || "__global__schema.ts";

  let globalSchema: GlobalSchema | undefined;
  const r = /(\w+).ts/;
  // do we still even need this...
  const paths = glob.sync(path.join(options.path, "*.ts"), {
    ignore: [`\d+_read_schema.ts`],
  });
  let potentialSchemas = {};
  for (const p of paths) {
    const basename = path.basename(p);
    if (basename === globalSchemaPath) {
      globalSchema = (await projectLoader.load(p)).default;
      continue;
    }

    const match = r.exec(basename);
    if (!match) {
      throw new Error(`non-typescript file ${p} returned by glob`);
    }
    let schema = match[1];
    // convert foo_schema.ts -> foo
    if (schema.endsWith("_schema")) {
      schema = schema.slice(0, -7);
    }
    let relativePath: string | undefined;
    const index = p.indexOf("src/schema");
    if (index !== -1) {
      relativePath = p.substring(index);
    }
    const s = (await projectLoader.load(p)).default;
    if (relativePath !== undefined) {
      s.schemaPath = relativePath;
    }
    potentialSchemas[toClassName(schema)] = s;
  }
  //  console.log(potentialSchemas);

  const result = await parseSchema(potentialSchemas, globalSchema, config);
  await writeJSONToStdout(result);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
