import {
  GraphQLFieldConfigMap,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLInterfaceType,
  GraphQLString,
} from "graphql";
import { GraphQLEdge, GraphQLEdgeConnection } from "./edge_connection";
import { GraphQLPageInfo } from "./page_info";
import { GraphQLEdgeInterface } from "../builtins/edge";
import { GraphQLConnectionInterface } from "../builtins/connection";
import type { Context, Data, Ent, Viewer } from "../../core/base";

type nodeType = GraphQLObjectType | GraphQLInterfaceType;
export class GraphQLEdgeType<
  TNode extends nodeType,
  TEdge extends Data,
  TViewer extends Viewer,
> extends GraphQLObjectType<GraphQLEdge<TEdge>, Context<TViewer>> {
  constructor(
    name: string,
    nodeType: TNode,
    optionalFields?: () => GraphQLFieldConfigMap<
      GraphQLEdge<TEdge>,
      Context<TViewer>
    >,
  ) {
    const optional = optionalFields?.();
    super({
      name: `${name}Edge`,
      fields: (): GraphQLFieldConfigMap<
        GraphQLEdge<TEdge>,
        Context<TViewer>
      > => ({
        node: {
          type: new GraphQLNonNull(nodeType),
        },
        cursor: {
          type: new GraphQLNonNull(GraphQLString),
        },
        ...optional,
      }),
      interfaces: [GraphQLEdgeInterface],
    });
  }
}

interface connectionOptions<T extends Data, TViewer extends Viewer> {
  fields?(): GraphQLFieldConfigMap<GraphQLEdge<T>, Context<TViewer>>;
}

export class GraphQLConnectionType<
  TNode extends nodeType,
  TEdge extends Data,
  TViewer extends Viewer,
> extends GraphQLObjectType<
  GraphQLEdgeConnection<Ent, TEdge, TViewer>,
  Context<TViewer>
> {
  edgeType: GraphQLEdgeType<TNode, TEdge, TViewer>;
  constructor(
    name: string,
    nodeType: TNode,
    options?: connectionOptions<TEdge, TViewer>,
  ) {
    const edgeType = new GraphQLEdgeType(name, nodeType, options?.fields);

    super({
      name: `${name}Connection`,
      fields: (): GraphQLFieldConfigMap<
        GraphQLEdgeConnection<Ent, TEdge, TViewer>,
        Context<TViewer>
      > => ({
        edges: {
          type: new GraphQLNonNull(
            new GraphQLList(new GraphQLNonNull(edgeType)),
          ),
          resolve: (source: GraphQLEdgeConnection<Ent, TEdge, TViewer>) => {
            return source.queryEdges();
          },
        },
        nodes: {
          type: new GraphQLNonNull(
            new GraphQLList(new GraphQLNonNull(nodeType)),
          ),
          resolve: (source: GraphQLEdgeConnection<Ent, TEdge, TViewer>) => {
            return source.queryNodes();
          },
        },
        pageInfo: {
          type: new GraphQLNonNull(GraphQLPageInfo),
          resolve: (source: GraphQLEdgeConnection<Ent, TEdge, TViewer>) => {
            return source.queryPageInfo();
          },
        },
        rawCount: {
          type: new GraphQLNonNull(GraphQLInt),
          resolve: (source: GraphQLEdgeConnection<Ent, TEdge, TViewer>) => {
            return source.queryTotalCount();
          },
        },
      }),
      interfaces: [GraphQLConnectionInterface],
    });

    this.edgeType = edgeType;
  }
}
