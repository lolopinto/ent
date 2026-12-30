import { IncomingMessage, ServerResponse } from "http";
import {
  IDViewer,
  RequestContext,
  Viewer,
  LoggedOutViewer,
  UUIDType,
} from "@snowtop/ent";
import { Guest, User } from "#src/ent/index";
import { getJWT } from "./jwt";

export class OurContext implements RequestContext {
  private viewer: Viewer = new LoggedOutViewer(this);

  constructor(
    public request: IncomingMessage,
    public response: ServerResponse,
  ) {}

  async authViewer(viewer: Viewer): Promise<void> {
    this.viewer = viewer;
  }

  async logout(): Promise<void> {
    this.viewer = new LoggedOutViewer(this);
  }

  getViewer(): Viewer {
    return this.viewer;
  }

  static async createFromRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<OurContext> {
    const ctx = new OurContext(request, response);
    const identity = getJWT(ctx).verify(request.headers.authorization);
    if (identity && (await UUIDType().valid(identity.id))) {
      const { id, kind } = identity;
      const viewer = new IDViewer(id, { context: ctx });
      const ent =
        kind === "guest"
          ? await Guest.load(viewer, id)
          : await User.load(viewer, id);
      if (ent) {
        await ctx.authViewer(new IDViewer(id, { context: ctx, ent }));
      }
    }
    return ctx;
  }
}
