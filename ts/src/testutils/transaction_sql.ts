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

// Both transactions must read the old state, but the second must not spend
// its retry budget while PostgreSQL is still flushing the first commit.
// Call afterRead after the decision read, before proceeding to write or commit.
export function runWithOverlappingReads<T>(
  [one, two]: [T, T],
  run: (input: T, afterRead: () => Promise<void>) => Promise<void>,
) {
  let signal!: () => void;
  const secondRead = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const first = run(one, () => secondRead);
  const second = run(two, async () => {
    signal();
    await first;
  });
  return [first, second];
}
