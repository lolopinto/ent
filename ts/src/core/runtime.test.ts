test("loading Ent leaves shared pg parsers intact", () => {
  jest.isolateModules(() => {
    const pg = require("pg");
    const oids = [1082, 1114, 1182];
    const before = oids.map((oid) => pg.types.getTypeParser(oid));
    require("./db");
    oids.forEach((oid, i) =>
      expect(pg.types.getTypeParser(oid)).toBe(before[i]),
    );
  });
});
