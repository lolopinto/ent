import { Context } from "@snowtop/ent";
import { gqlContextType, gqlQuery } from "@snowtop/ent/graphql";
import { GraphQLString } from "graphql";
import { Event } from "#src/ent/index";

export class EventResolver {
  @gqlQuery({
    class: "EventResolver",
    name: "eventSlugAvailable",
    type: Boolean,
    args: [
      {
        name: "slug",
        type: GraphQLString,
      },
    ],
    async: true,
  })
  async emailAvailable(slug: string) {
    // TODO add context here...
    const id = await Event.loadIdFromSlug(slug);
    return id === undefined;
  }

  @gqlQuery({
    class: "EventResolver",
    name: "event",
    type: "Event",
    nullable: true,
    async: true,
    args: [
      gqlContextType(),
      {
        name: "slug",
        type: GraphQLString,
      },
    ],
  })
  async event(context: Context, slug: string) {
    return Event.loadFromSlug(context.getViewer(), slug);
  }
}
