import { gqlField, gqlObjectType } from "@snowtop/ent/graphql";
import { Viewer } from "@snowtop/ent";
import { Guest, User } from "#src/ent/index";

// TODO we should expecially throw for "Viewer"
@gqlObjectType({ name: "Viewer" })
export class GraphQLViewer {
  constructor(private viewer: Viewer) {}

  @gqlField({
    class: "GraphQLViewer",
    type: User,
    nullable: true,
    async: true,
  })
  async user(): Promise<User | null> {
    const ent = await this.viewer.viewer();
    return ent instanceof User ? ent : null;
  }

  @gqlField({
    class: "GraphQLViewer",
    type: Guest,
    nullable: true,
    async: true,
  })
  async guest(): Promise<Guest | null> {
    const ent = await this.viewer.viewer();
    return ent instanceof Guest ? ent : null;
  }
}
