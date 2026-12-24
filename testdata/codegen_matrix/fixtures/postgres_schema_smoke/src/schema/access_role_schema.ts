import { Schema, StringType } from "@snowtop/ent/schema";

const id = StringType({ primaryKey: true });
id.type.postgresType = "citext";
id.type.dbExtension = "citext";

const AccessRoleSchema: Schema = {
  tableName: "matrix_pg_access_roles",
  fields: {
    id,
    description: StringType({ fetchOnDemand: true }),
  },
};

export default AccessRoleSchema;
