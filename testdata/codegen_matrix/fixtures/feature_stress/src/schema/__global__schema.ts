import { GlobalSchema, StringType } from "@snowtop/ent/schema";

const globalSchema: GlobalSchema = {
  extraEdgeFields: {
    metadata: StringType({ nullable: true }),
  },
  edgeIndices: [
    {
      columns: ["time"],
      name: "time_lookup",
      where: "time IS NOT NULL",
    },
  ],
};

export default globalSchema;
