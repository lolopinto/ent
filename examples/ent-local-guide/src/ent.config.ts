import { PostGISExtension } from "@snowtop/ent-postgis";

export default {
  extensions: [PostGISExtension({ installSchema: "public" })],
};
