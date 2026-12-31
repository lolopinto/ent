import * as path from "path";
import { load } from "js-yaml";
import { ConfigWithCodegen } from "../core/config";
import * as fs from "fs";
import { PACKAGE } from "../core/const";

export interface customInfo {
  viewerInfo: {
    path: string;
    name: string;
  };
  globalSchemaPath?: string;
}

// also used in parse schema logic
export function getCustomInfo(): customInfo {
  let yaml: ConfigWithCodegen | undefined = {};

  try {
    yaml = load(
      fs.readFileSync(path.join(process.cwd(), "ent.yml"), {
        encoding: "utf8",
      }),
    ) as ConfigWithCodegen;

    if (yaml?.codegen?.templatizedViewer) {
      return {
        viewerInfo: yaml.codegen.templatizedViewer,
        globalSchemaPath: yaml.globalSchemaPath,
      };
    }
  } catch (e) {}
  return {
    viewerInfo: {
      path: PACKAGE,
      name: "Viewer",
    },
    globalSchemaPath: yaml.globalSchemaPath,
  };
}
