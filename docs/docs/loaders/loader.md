---
sidebar_position: 1
sidebar_label: "Loader"
---

# Loader

Loader is the core primitive of data fetching used by the framework. It's used by the generated code to fetch data and retrieve from the [context cache](/docs/core-concepts/context-caching) as needed.

This section is only relevant when writing [custom queries](/docs/custom-data-access/custom-queries) or to peek under the hood to figure out how things work.

## Loader API

```ts
export type LoadManyResult<V> = Array<V | Error>;

export interface Loader<T, V> {
  context?: Context;
  load(key: T): Promise<V>;
  loadMany?(keys: T[]): Promise<LoadManyResult<V | null>>;
  clearAll(): any;
}
```

### Handling batch results

When a loader implements `loadMany(keys)`, each result corresponds to the key at the same position. A missing row can produce `null`. A [DataLoader](https://github.com/graphql/dataloader)-backed batch can resolve with an `Error` for a failed key alongside successful results. A direct database read without a context can also reject the whole batch.

```ts
if (loader.loadMany) {
  const results = await loader.loadMany(keys);
  for (const result of results) {
    if (result instanceof Error) {
      throw result;
    }
    if (result !== null) {
      // Use the loaded value.
    }
  }
}
```

Generated entity methods such as `User.loadMany(viewer, ...ids)` return a `Map<ID, User>` keyed by stored ID. They omit missing or inaccessible entities and propagate database errors.

## LoaderFactory

As the name suggests, `LoaderFactory` is a factory instance used to create Loaders. Because we cache data on a per-request basis, we create a new instance of `Loader` for each new request as needed.

API looks like:

```ts
export interface LoaderFactory<T, V> {
  name: string; // used to have a per-request cache of each loader type

  // when context is passed, there's potentially opportunities to batch data in the same
  // request
  // when no context is passed, no batching possible (except with explicit call to loadMany API)
  createLoader(context?: Context): Loader<T, V>;
}
```
