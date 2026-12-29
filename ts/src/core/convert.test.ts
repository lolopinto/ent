import { DateTime } from "luxon";
import {
  convertDate,
  convertDateList,
  convertNullableDate,
  readField,
} from "./convert";

describe("timestamp conversion", () => {
  test("reads canonical UTC timestamps without Luxon", () => {
    const inputs = [
      "0099-01-02T03:04:05.006Z",
      "1969-12-31T23:59:59.999Z",
      "2024-02-29T00:00:00.000Z",
    ];
    const parse = jest.spyOn(DateTime, "fromISO");
    try {
      expect(convertDateList(inputs).map((d) => d.toISOString())).toEqual(
        inputs,
      );
      const date = new Date(0);
      expect(convertDate(date)).toBe(date);
      expect(convertNullableDate(null)).toBeNull();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  test("keeps the existing parser for other formats and normalized dates", () => {
    const parse = jest.spyOn(DateTime, "fromISO");
    try {
      expect(convertDate("2024-W09-4T00:00:00Z").toISOString()).toBe(
        "2024-02-29T00:00:00.000Z",
      );
      expect(convertDate("2024-02-29T01:30:00.123+01:30").toISOString()).toBe(
        "2024-02-29T00:00:00.123Z",
      );
      // Native parsing can roll an invalid day into the following month.
      const invalidDay = "2023-02-29T00:00:00.000Z";
      expect(convertDate(invalidDay).getTime()).toBe(Date.parse(invalidDay));
      expect(parse).toHaveBeenCalledWith(invalidDay);
      expect(convertDate("2024-13-01T00:00:00.000Z").getTime()).toBeNaN();
    } finally {
      parse.mockRestore();
    }
  });
});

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
