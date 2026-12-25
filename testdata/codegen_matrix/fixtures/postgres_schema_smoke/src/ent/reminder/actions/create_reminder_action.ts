import {
  CreateReminderActionBase,
  type CreateReminderActionTriggers,
} from "../../generated/reminder/actions/create_reminder_action_base";

export type { ReminderCreateInput } from "../../generated/reminder/actions/create_reminder_action_base";

export default class CreateReminderAction extends CreateReminderActionBase {
  getTriggers(): CreateReminderActionTriggers {
    return [
      {
        changeset(builder, input) {
          builder.updateInput({
            scheduled: input.scheduled ?? "2026-02-12",
            labels: ["trigger"],
          });
        },
      },
    ];
  }
}
