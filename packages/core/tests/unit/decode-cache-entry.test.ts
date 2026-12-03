import { describe, it, expect } from "vitest";
import { decodeCacheEntry, parseCachedJson } from "../../src/index.js";

describe("decodeCacheEntry", () => {
  it("decodes a permanent entry", () => {
    expect(decodeCacheEntry('{"value":"v","expiresAt":null}')).toEqual({
      value: "v",
      expiresAt: null,
    });
  });

  it("decodes an entry with a finite expiry", () => {
    expect(
      decodeCacheEntry('{"value":{"a":1},"expiresAt":1700000000000}'),
    ).toEqual({
      value: { a: 1 },
      expiresAt: 1700000000000,
    });
  });

  it("decodes a stored null value as a hit", () => {
    expect(decodeCacheEntry('{"value":null,"expiresAt":null}')).toEqual({
      value: null,
      expiresAt: null,
    });
  });

  it.each([
    ["invalid JSON", "{not json"],
    ["JSON null", "null"],
    ["an array", "[1,2]"],
    ["a number", "42"],
    ["a string", '"text"'],
    ["an empty object", "{}"],
    ["a missing value", '{"expiresAt":null}'],
    ["a missing expiresAt", '{"value":1}'],
    ["a string expiresAt", '{"value":1,"expiresAt":"soon"}'],
    ["a non-finite expiresAt", '{"value":1,"expiresAt":1e400}'],
  ])("returns null for %s", (_label, raw) => {
    expect(decodeCacheEntry(raw)).toBeNull();
  });

  describe("__proto__ keys", () => {
    it.each([
      [
        "a top-level key",
        '{"value":{"__proto__":{"isAdmin":true},"id":7},"expiresAt":null}',
      ],
      [
        "a nested key",
        '{"value":{"user":{"__proto__":{"isAdmin":true},"id":7}},"expiresAt":null}',
      ],
      [
        "a key inside an array",
        '{"value":[{"__proto__":{"isAdmin":true},"id":7}],"expiresAt":null}',
      ],
      [
        "a \\u-escaped key",
        '{"value":{"\\u005f_proto__":{"isAdmin":true},"id":7},"expiresAt":null}',
      ],
    ])("drops %s", (_label, raw) => {
      const entry = decodeCacheEntry<unknown>(raw);
      expect(entry).not.toBeNull();
      const serialized = JSON.stringify(entry!.value);
      expect(serialized).not.toContain("__proto__");
      expect(serialized).toContain('"id":7');
    });

    it("leaves nothing for Object.assign to turn into a prototype", () => {
      const entry = decodeCacheEntry<Record<string, unknown>>(
        '{"value":{"__proto__":{"isAdmin":true}},"expiresAt":null}',
      );
      const merged = Object.assign({}, entry!.value) as { isAdmin?: boolean };
      expect(merged.isAdmin).toBeUndefined();
      expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    });

    it("keeps ordinary keys and escaped text intact", () => {
      expect(
        decodeCacheEntry(
          '{"value":{"constructor":"Ferrari","note":"caf\\u00e9 __proto__"},"expiresAt":null}',
        ),
      ).toEqual({
        value: { constructor: "Ferrari", note: "café __proto__" },
        expiresAt: null,
      });
    });
  });
});

describe("parseCachedJson", () => {
  it("parses like JSON.parse but drops __proto__ keys", () => {
    expect(parseCachedJson('{"a":[1,{"__proto__":{"x":1},"b":2}]}')).toEqual({
      a: [1, { b: 2 }],
    });
    expect(parseCachedJson('"plain"')).toBe("plain");
  });

  it("throws on invalid JSON", () => {
    expect(() => parseCachedJson("{not json")).toThrow(SyntaxError);
  });
});
