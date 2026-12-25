import {
  ActionOperation,
  DateType,
  EntSchema,
  optionalField,
  StringListType,
  StringType,
} from "@snowtop/ent/schema";

export default new EntSchema({
  fields: {
    title: StringType(),
    scheduled: DateType(),
    labels: StringListType({ disableUserEditable: true }),
  },
  actions: [
    {
      operation: ActionOperation.Create,
      fields: ["title", optionalField("scheduled")],
    },
  ],
});
