import { PgVectorExtension } from "@snowtop/ent-pgvector";

export default {
  extensions: [PgVectorExtension({ installSchema: "public" })],
};
