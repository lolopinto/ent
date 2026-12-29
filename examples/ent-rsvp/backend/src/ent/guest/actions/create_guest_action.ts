import { randomBytes } from "node:crypto";
import { CreateGuestActionBase } from "#src/ent/generated/guest/actions/create_guest_action_base";
import type {
  GuestCreateInput,
  CreateGuestActionTriggers,
} from "#src/ent/generated/guest/actions/create_guest_action_base";
import { AllowIfEventCreatorPrivacyPolicy } from "#src/ent/event/privacy/event_creator";
import CreateAuthCodeAction from "#src/ent/auth_code/actions/create_auth_code_action";

export type { GuestCreateInput };

// we're only writing this once except with --force and packageName provided
export default class CreateGuestAction extends CreateGuestActionBase {
  getPrivacyPolicy() {
    // only creator of event can create guest
    return new AllowIfEventCreatorPrivacyPolicy(this.input.eventId);
  }

  getTriggers(): CreateGuestActionTriggers {
    return [
      {
        async changeset(builder, input) {
          if (!input.emailAddress) {
            return;
          }
          return CreateAuthCodeAction.create(builder.viewer, {
            code: randomBytes(32).toString("base64url"),
            guestId: builder,
            emailAddress: input.emailAddress,
          }).changeset();
        },
      },
    ];
  }
}
