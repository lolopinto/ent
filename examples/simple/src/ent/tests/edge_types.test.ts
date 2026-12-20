import { DB } from "@snowtop/ent";
import { EdgeType } from "../generated/types";

test("generated edge IDs match the SQL snapshot by edge name", async () => {
  const { rows } = await DB.getInstance()
    .getPool()
    .query("SELECT edge_name, edge_type FROM assoc_edge_config");

  const snapshot = Object.fromEntries(
    rows.map(({ edge_name, edge_type }) => [edge_name, edge_type]),
  );
  const generated = Object.fromEntries(
    Object.entries(EdgeType).map(([name, id]) => [`${name}Edge`, id]),
  );
  expect(generated).toEqual(snapshot);
});
