import { describe, expect, it } from "vitest";
import { decodeJson, Fields, JsonNumber } from "../src/decode.js";
import { Decimal, ProtocolError } from "../src/index.js";

const row = (json: string): Fields => new Fields(decodeJson(new TextEncoder().encode(json)), "row");

describe("Decimal", () => {
  it.each(["0", "0.00", "605.90", "-0.0001", "-12", "123456789012345678.000000000000000001"])(
    "keeps every digit of %s",
    (text) => {
      const value = row(JSON.stringify({ size: text })).decimal("size");
      expect(value.toString()).toBe(text);
      expect(String(value)).toBe(text);
      expect(JSON.stringify({ value })).toBe(JSON.stringify({ value: text }));
    },
  );

  it("has no negative zero", () => {
    expect(Decimal.parse("-0").toString()).toBe("0");
    expect(Decimal.parse("-0.00").toString()).toBe("0.00");
  });

  it("compares amounts and not text", () => {
    const [nine, ten] = [Decimal.parse("9"), Decimal.parse("10.0")];
    expect(nine.compare(ten)).toBe(-1);
    expect(ten.compare(nine)).toBe(1);
    expect(Decimal.parse("-1").compare(Decimal.parse("-1.5"))).toBe(1);
    expect(Decimal.parse("2999.10").equals(Decimal.parse("2999.1"))).toBe(true);
    expect(Decimal.parse("2999.10").toNumber()).toBe(2999.1);
    expect(() => (nine as unknown as number) < (ten as unknown as number)).toThrow(TypeError);
  });

  it("cannot change", () => {
    const value = Decimal.parse("1.5");
    expect(() => {
      (value as { scale: number }).scale = 0;
    }).toThrow(TypeError);
  });

  it.each(["", "1e3", "1\n", "1".repeat(39)])("refuses %j", (text) => {
    expect(() => Decimal.parse(text)).toThrow(RangeError);
  });
});

describe("Fields", () => {
  it.each([
    ...["1", "1.5", "true", "null", '""', '" 1"', '"1\\n"', '"+1"', '"01"', '".5"', '"1."'],
    ...['"1e3"', '"NaN"', '"\u0661"', `"${"1".repeat(39)}"`, `"0.${"0".repeat(38)}"`],
  ])("refuses %s as a decimal", (json) => {
    expect(() => row(`{"size": ${json}}`).decimal("size")).toThrow(/row\.size is not/);
  });

  it.each([
    ...["true", "-1", "9007199254740992", "9007199254740993", '"1"', "null", "1.0", "1e3", "0.5"],
    ...["9007199254740990.6", "1e400"],
  ])("refuses %s as an integer", (json) => {
    expect(() => row(`{"count": ${json}}`).integer("count")).toThrow(/row\.count is not/);
  });

  it("takes every safe integer", () => {
    const fields = row('{"a": 9007199254740991, "b": -0, "c": null}');
    expect(fields.integer("a")).toBe(Number.MAX_SAFE_INTEGER);
    expect(fields.integer("b")).toBe(0);
    expect(fields.integerOrNull("c")).toBeNull();
  });

  it("tells a missing field from null", () => {
    expect(row('{"mark": null}').decimalOrNull("mark")).toBeNull();
    for (const name of ["mark", "toString", "__proto__"]) {
      expect(() => row("{}").decimalOrNull(name)).toThrow(/missing/);
    }
  });

  it("refuses what is not an object or a list", () => {
    for (const json of ["[]", "null", "1.5", '"x"']) expect(() => row(json)).toThrow(ProtocolError);
    expect(() => row('{"a": {}}').rows("a", (f) => f)).toThrow(/not a list/);
    expect(() => row('{"a": {"b": 1}}').textMap("a")).toThrow(/row\.a\.b is not a string/);
    expect(() => row('{"a": {"b": 1}}').decimalMap("a")).toThrow(/row\.a\.b is not a decimal/);
  });
});

describe("decodeJson", () => {
  it("never gives a number that lost digits", () => {
    expect(row('{"a": {"x": 0.1, "y": 9007199254740993, "z": 2}}').rawMap("a")).toEqual({
      x: new JsonNumber("0.1"),
      y: new JsonNumber("9007199254740993"),
      z: 2,
    });
  });

  it.each([
    ["NaN", "NaN"],
    ["a cut object", "{"],
    ["wrong UTF-8", Uint8Array.of(0x22, 0xff, 0x22)],
    ["a very deep list", "[".repeat(200_000)],
  ])("refuses %s and lets it be tried again", (_, body) => {
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    let caught: unknown;
    try {
      decodeJson(bytes);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProtocolError);
    expect(caught).toMatchObject({ retryable: true });
  });
});
