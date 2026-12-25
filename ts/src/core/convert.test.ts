import { readField } from "./convert";

test.each([null, undefined])(
  "preserves %p before triggers and defaults",
  (value) => {
    const decode = jest.fn();
    expect(readField(value, "owner", "createPrivacy", {}, decode)).toBe(value);
    expect(decode).not.toHaveBeenCalled();
    expect(() => readField(value, "owner", "load", {})).toThrow(/owner/);
    expect(readField(value, "owner", "load", { nullable: true })).toBe(value);
  },
);

test("checks decoded and nested values against the stored shape", () => {
  const days = '["2026-01-02",null]';
  expect(() =>
    readField(
      days,
      "days",
      "load",
      { nullable: true, nullableContents: false },
      JSON.parse,
    ),
  ).toThrow(/days/);
  expect(
    readField(days, "days", "load", { nullableContents: true }, JSON.parse),
  ).toEqual(["2026-01-02", null]);
  expect(() => readField("null", "prefs", "load", {}, JSON.parse)).toThrow(
    /prefs/,
  );
  expect(() =>
    readField({}, "days", "load", { nullableContents: false }),
  ).toThrow(/days/);
  expect(readField("0", "count", "createPrivacy", {}, Number)).toBe(0);
});

test("user converters receive nulls without bypassing the read contract", () => {
  const transform = jest.fn(() => "empty");
  const read = (raw: unknown) =>
    readField(raw, "key", "load", { nullable: true }, undefined, transform);
  expect(read(undefined)).toBeUndefined();
  expect(transform).not.toHaveBeenCalled();
  expect(read(null)).toBe("empty");
  expect(transform).toHaveBeenCalledWith(null);
  expect(() =>
    readField(undefined, "key", "load", {}, undefined, transform),
  ).toThrow(/key/);
});
