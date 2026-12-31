import { checkSchemaImports } from "../parse_schema/check_imports";

checkSchemaImports(process.cwd(), process.argv[2]).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
