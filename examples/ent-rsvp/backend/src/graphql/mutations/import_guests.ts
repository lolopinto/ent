import { ID, RequestContext, Data, Ent } from "@snowtop/ent";
import {
  gqlContextType,
  gqlFileUpload,
  gqlMutation,
} from "@snowtop/ent/graphql";
import { Action, Builder } from "@snowtop/ent/action";
import { GraphQLID } from "graphql";
import { Event } from "src/ent";
import type { FileUpload } from "@snowtop/ent/graphql/upload";
import { parse } from "csv-parse";
import { pipeline } from "node:stream/promises";
import CreateGuestGroupAction from "src/ent/guest_group/actions/create_guest_group_action";
import CreateGuestAction from "src/ent/guest/actions/create_guest_action";
import { BaseAction } from "@snowtop/ent/action/experimental_action";
import { EventBuilder } from "src/ent/generated/event/actions/event_builder";

export class ImportGuestResolver {
  @gqlMutation({
    class: "ImportGuestResolver",
    type: Event,
    args: [
      gqlContextType(),
      {
        name: "eventId",
        type: GraphQLID,
      },
      {
        name: "file",
        type: gqlFileUpload,
      },
    ],
    async: true,
  })
  async importGuests(
    context: RequestContext,
    eventId: ID,
    file: Promise<FileUpload>,
  ) {
    const upload = await file;

    const event = await Event.loadX(context.getViewer(), eventId);

    const parser = parse({ trim: true, skipEmptyLines: true });
    const actions = await pipeline(upload.createReadStream(), parser, () => {
      // Let pipeline destroy the parser on failure. On Node 22, closing the
      // iterator early can mask a CSV validation error with AbortError.
      const records = parser.iterator({ destroyOnReturn: false });
      return this.guestActions(context, eventId, records);
    });

    const action = BaseAction.bulkAction(event, EventBuilder, ...actions);
    return action.saveX();
  }

  private async guestActions(
    context: RequestContext,
    eventId: ID,
    records: AsyncIterable<string[]>,
  ) {
    let requiredColumns = new Set(["invitationName", "name", "emailAddress"]);

    let actions: Action<Ent, Builder<Ent>>[] = [];

    let parsedHeaders = false;
    let columns: string[] = [];
    let extraColumns: string[] = [];

    for await (const record of records) {
      if (!parsedHeaders) {
        for (const val of record) {
          columns.push(val);
          if (!requiredColumns.has(val)) {
            extraColumns.push(val);
          }
          requiredColumns.delete(val);
        }
        parsedHeaders = true;

        if (requiredColumns.size) {
          let missingCols: string[] = [];
          for (const col of requiredColumns) {
            missingCols.push(col);
          }
          throw new Error(
            `required columns ${missingCols.join(",")} not provided`,
          );
        }
        continue;
      }

      const r = /^additional\s?guest(\s?(\d+)?\s?(email.*)?)?$/i;
      let row: Data = {};
      let extraGuests: Data[] = [];
      for (let i = 0; i < record.length; i++) {
        let column = columns[i];
        let value = record[i];

        const match = r.exec(column);
        // expected. let's bounce
        if (!match) {
          row[column] = value;
          continue;
        }
        if (!value) {
          continue;
        }
        let guestCount = 0;
        if (match[2]) {
          guestCount = parseInt(match[2], 10);
        }
        let extraGuest = extraGuests[guestCount] || {};
        if (extraGuests[guestCount] == undefined) {
          extraGuests[guestCount] = {};
        }
        if (match[3]) {
          extraGuest.emailAddress = value;
        } else {
          extraGuest.name = value;
        }

        extraGuests[guestCount] = extraGuest;
      }

      // TODO this can be updated to check for duplicates but we don't care about that since not a real world program
      let groupAction = CreateGuestGroupAction.create(context.getViewer(), {
        invitationName: row.invitationName,
        eventId,
      });
      actions.push(groupAction);
      actions.push(
        CreateGuestAction.create(context.getViewer(), {
          eventId,
          guestGroupId: groupAction.builder,
          name: row.name,
          emailAddress: row.emailAddress,
        }),
      );

      extraGuests.forEach((guest) =>
        actions.push(
          CreateGuestAction.create(context.getViewer(), {
            eventId,
            guestGroupId: groupAction.builder,
            name: guest.name,
            emailAddress: guest.emailAddress,
          }),
        ),
      );
    }

    return actions;
  }
}
