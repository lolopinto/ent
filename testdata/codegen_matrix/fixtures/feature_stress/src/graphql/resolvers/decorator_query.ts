import { gqlQuery } from "@snowtop/ent/graphql/graphql.js";
import { runtimeReady } from "#src/ready";

export class DecoratedRuntimeResolver {
  @gqlQuery({
    class: "DecoratedRuntimeResolver",
    name: "decoratedRuntimeReady",
    type: Boolean,
    async: true,
  })
  async runtimeReady(): Promise<boolean> {
    return runtimeReady;
  }
}
