import { mapWithConcurrency } from "./async_utils";

describe("mapWithConcurrency", () => {
  const delays = [30, 10, 25, 5, 20];

  async function runWithLimit(limit: number) {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = [1, 2, 3, 4, 5];

    const results = await mapWithConcurrency(
      items,
      limit,
      async (item, idx) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, delays[idx]));
        inFlight -= 1;
        return item * 2;
      },
    );

    return { maxInFlight, results };
  }

  test("a single item is mapped once at index zero", async () => {
    const mapper = jest.fn(async (item: number, index: number) => item + index);
    expect(await mapWithConcurrency([42], Infinity, mapper)).toEqual([42]);
    expect(mapper).toHaveBeenCalledTimes(1);
    expect(mapper).toHaveBeenCalledWith(42, 0);
  });

  test("a single item propagates both throws and rejections", async () => {
    const error = new Error("mapper failed");
    await expect(
      mapWithConcurrency([1], 1, () => {
        throw error;
      }),
    ).rejects.toBe(error);
    await expect(
      mapWithConcurrency([1], 1, () => Promise.reject(error)),
    ).rejects.toBe(error);
  });

  test("runs sequentially with limit 1", async () => {
    const { maxInFlight, results } = await runWithLimit(1);
    expect(maxInFlight).toBe(1);
    expect(results).toStrictEqual([2, 4, 6, 8, 10]);
  });

  test("runs concurrently with limit 2", async () => {
    const { maxInFlight, results } = await runWithLimit(2);
    expect(maxInFlight).toBe(2);
    expect(results).toStrictEqual([2, 4, 6, 8, 10]);
  });
});
