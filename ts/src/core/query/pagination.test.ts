import { Allow, Data, Deny, EdgeQueryableDataOptions, Ent, ID } from "../base";
import { Eq } from "../clause";
import { LoggedOutViewer } from "../viewer";
import { AnyEnt } from "../../testutils/builder";
import { GraphQLEdgeConnection } from "../../graphql/query/edge_connection";
import { BaseEdgeQuery, IDInfo } from "./query";
import { CustomClauseQuery } from "./custom_clause_query";

const viewer = new LoggedOutViewer();
const rows = [{ id: "row-1" }, { id: "row-2" }, { id: "row-3" }];

class GroupedQuery extends BaseEdgeQuery<Ent, AnyEnt, Data> {
  constructor() {
    super(viewer, {
      cursorCol: "id",
      orderby: [{ column: "id", direction: "ASC" }],
    });
  }
  async sourceEnt(_id: ID) {
    return null;
  }
  getTableName() {
    return "unused";
  }
  async queryRawCount() {
    return rows.length;
  }
  async queryAllRawCount() {
    return new Map([["parent", rows.length]]);
  }
  dataToID(row: Data) {
    return row.id;
  }
  protected async loadRawIDs(add: (src: ID | Ent) => void) {
    add("parent");
  }
  protected async loadRawData(
    infos: IDInfo[],
    _options: EdgeQueryableDataOptions,
  ) {
    for (const info of infos) {
      this.edges.set(info.id, info.invalidated ? [] : rows);
    }
  }
  protected async loadEntsFromEdges(_id: ID, data: Data[]) {
    return data.map((row) => new AnyEnt(viewer, row));
  }
  getCursor(row: Data) {
    return super.getCursor(row).replace(/=+$/, "");
  }
}

describe("grouped query storage", () => {
  test("page fallback leaves both maps unused until paginationInfo is requested", async () => {
    const query = new GroupedQuery().first(rows.length);
    expect(() => query.paginationInfo()).toThrow("until query is dispatched");
    expect(query["pagination"]).toBeUndefined();
    expect(await query.queryPageInfo()).toEqual({
      hasNextPage: false,
      hasPreviousPage: false,
      startCursor: "",
      endCursor: "",
    });
    expect(query["idMap"]).toBeUndefined();
    expect(query["pagination"]).toBeUndefined();

    const pages = query.paginationInfo();
    expect(pages.size).toBe(0);
    expect(query.paginationInfo()).toBe(pages);
  });

  test("a paginated result is stored before the map is requested", async () => {
    const query = new GroupedQuery().first(1);
    const page = await query.queryPageInfo();
    expect(page.hasNextPage).toBe(true);
    expect(query.paginationInfo().get("parent")).toBe(page);
    expect(query["idMap"]).toBeUndefined();
  });

  test("privacy uses supplied source entities and resolves only bare IDs", async () => {
    const source = new AnyEnt(viewer, { id: "supplied" });
    class MixedQuery extends GroupedQuery {
      protected async loadRawIDs(add: (src: ID | Ent) => void) {
        add(source);
        add("bare");
      }
    }
    const query = new MixedQuery();
    const resolve = jest.spyOn(query, "sourceEnt");
    jest.spyOn(query, "getPrivacyPolicy").mockReturnValue({
      rules: [
        {
          async apply(_viewer, ent) {
            return ent === source ? Allow() : Deny();
          },
        },
      ],
    });
    const edges = await query.queryAllEdges();
    expect(edges.get("supplied")).toEqual(rows);
    expect(edges.get("bare")).toEqual([]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith("bare");
    expect(query["pagination"]).toBeUndefined();
  });
});

class SingleQuery extends CustomClauseQuery<AnyEnt> {
  constructor() {
    super(viewer, {
      name: "cursor-override",
      clause: Eq("id", "unused"),
      loadEntOptions: AnyEnt.loaderOptions("unused", ["id"]),
    });
  }
  protected async loadRawData(_options: EdgeQueryableDataOptions) {
    return rows;
  }
  getCursor(row: Data) {
    return super.getCursor(row).replace(/=+$/, "");
  }
}

describe.each([GroupedQuery, SingleQuery])("%p cursor overrides", (Query) => {
  test.each([
    "first",
    "last",
  ] as const)("%s page info matches connection edge cursors", async (direction) => {
    const query = new Query()[direction](2);
    const connection = new GraphQLEdgeConnection(viewer, async () => query);
    const [edges, page] = await Promise.all([
      connection.queryEdges(),
      connection.queryPageInfo(),
    ]);
    expect(edges).toHaveLength(2);
    expect(page.hasNextPage).toBe(direction === "first");
    expect(page.hasPreviousPage).toBe(direction === "last");
    expect(page.startCursor).toBe(edges[0].cursor);
    expect(page.endCursor).toBe(edges[1].cursor);
    expect(page.startCursor).not.toMatch(/=$/);
    expect(page.endCursor).not.toMatch(/=$/);
    expect([...query.paginationInfo().values()]).toEqual([page]);
  });
});
