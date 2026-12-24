import { defineConfig } from "@snowtop/ent/config";

export default defineConfig({
  extensions: [{ name: "citext", installSchema: "public" }],
});
