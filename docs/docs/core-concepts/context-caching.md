---
sidebar_position: 6
---

# Context Caching

To speed up applications, we end up caching data in memory to avoid repeated trips to the database. Since we create a [new `Context` per request](/docs/core-concepts/context#new-request), we depend on the context cache (if available).

```ts
// hits database
const user = await User.loadX(viewer, id);
// hits cache
const user2 = await User.loadX(viewer, id);
```

With a shared `ContextCache`, concurrent calls to `loadRow`, `loadRowX` and `loadRows` reuse a pending query for the same table, selected fields, predicates and other query options. Single-row and list reads have separate caches. A missing row and an empty list are cacheable results. `loadRowX` still throws when the row is missing. A failed database request can be retried.

```ts
const options = {
  tableName: "users",
  fields: ["id"],
  clause: query.Eq("id", id),
  context: viewer.context,
};
const [first, second] = await Promise.all([loadRow(options), loadRow(options)]);
// One SELECT, including when both results are null.
```

The `onQueryCacheHit` metrics hook fires once per reused read. Its optional `source` field is `"inflight"` when the caller joins a pending query and `"completed"` when a cached result is available, including a missing row or an empty list. An in-flight event records the caller joining the query even if that query later fails.

The cache applies the loader entry limit separately to completed single-row and list results. Pending queries are shared until they finish or the cache is cleared. Raw SQL and parameterized SQL passed to `loadCustomData` run on every call. You can also use [DataLoader](https://github.com/graphql/dataloader) to batch reads for different keys.

## Single-edge reads

With a shared context, `loadEdgeForID2`, association loaders, `queryID2`, `queryAllID2` and edge privacy rules reuse the same row for an identical edge lookup. Each caller still constructs its own edge and runs its own privacy checks. DataLoader batches different pairs for the same edge type and effective filters, up to the batch size limit. For example, `queryAllID2` can check several sources against one destination in one SELECT.

Unique edges loaded by `loadUniqueEdge` or `loadUniqueNode` batch separately by source. Missing pairs return `undefined` and missing unique edges return `null`.

## Clearing the cache

Ent clears the supplied context cache on writes and at action transaction boundaries. A pending query can still return to its original caller after a clear, but its result cannot replace newer cached data. Use a [fresh context per request](/docs/core-concepts/context#new-request). When writing outside Ent, call `context.cache?.clearCache()` before reusing that context. A context does not select a transaction connection or synchronize caches across requests.

```ts
// hits database
const user = await User.loadX(viewer, id);
// hits cache
const user2 = await User.loadX(viewer, id);
// perform some write
await CreateFooAction.create(viewer, input).saveX();

// hits database
const user3 = await User.loadX(viewer, id);
```

## No context

If the `Viewer` has no context, all queries hit the database.

```ts
// vc. no context
const vc = new LoggedOutViewer();
// hits database
const user = await User.loadX(vc, id);
// hits database
const user2 = await User.loadX(vc, id);
```
