import DB from "../core/db";

export async function captureSQL(run: () => Promise<void>): Promise<string[]> {
  const db = DB.getInstance();
  const acquire = db.getNewClient.bind(db);
  const statements: string[] = [];
  const spy = jest
    .spyOn(db, "getNewClient")
    .mockImplementationOnce(async () => {
      const client = await acquire();
      for (const method of ["query", "queryAll", "exec"] as const) {
        const query = client[method].bind(client);
        client[method] = async (sql, values) => {
          statements.push(sql);
          return query(sql, values);
        };
      }
      return client;
    });
  try {
    await run();
    return statements.filter((sql) => sql.startsWith("SELECT"));
  } finally {
    spy.mockRestore();
  }
}
