import { defineConfig } from "@snowtop/ent/config";

export default defineConfig({
  extensions: [
    {
      name: "pg_trgm",
      provisionedBy: "ent",
      installSchema: "public",
    },
  ],
});
