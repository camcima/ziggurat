import { describe, it, expect, beforeEach, vi } from "vitest";
import { RedisAdapter } from "../../src/redis-adapter.js";
import type { Redis } from "ioredis";

/**
 * In-memory stand-in for ioredis. Like the real client, a `keyPrefix` is
 * prepended to key arguments (GET/SET/DEL/UNLINK...) but not to a SCAN
 * MATCH pattern, and SCAN replies carry the full physical key names.
 */
function createMockRedis(keyPrefix = ""): Redis {
  const kp = (key: string) => keyPrefix + key;
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();

  return {
    options: { keyPrefix },
    get: vi.fn(async (key: string) => store.get(kp(key)) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(kp(key), value);
      return "OK";
    }),
    psetex: vi.fn(async (key: string, ms: number, value: string) => {
      store.set(kp(key), value);
      ttls.set(kp(key), Date.now() + ms);
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      for (const key of keys.flat()) {
        store.delete(kp(key));
      }
      return keys.flat().length;
    }),
    scan: vi.fn(async (_cursor: string, _match: string, pattern: string) => {
      const prefix = pattern.replaceAll("*", "");
      const matching = Array.from(store.keys()).filter((k) =>
        k.startsWith(prefix),
      );
      return ["0", matching];
    }),
    flushdb: vi.fn(async () => {
      store.clear();
      ttls.clear();
      return "OK";
    }),
    pipeline: vi.fn(() => {
      const commands: Array<() => [Error | null, unknown]> = [];
      const pipe = {
        get: vi.fn((key: string) => {
          commands.push(() => {
            const val = store.get(kp(key)) ?? null;
            return [null, val];
          });
          return pipe;
        }),
        set: vi.fn((key: string, value: string) => {
          commands.push(() => {
            store.set(kp(key), value);
            return [null, "OK"];
          });
          return pipe;
        }),
        psetex: vi.fn((key: string, ms: number, value: string) => {
          commands.push(() => {
            store.set(kp(key), value);
            ttls.set(kp(key), Date.now() + ms);
            return [null, "OK"];
          });
          return pipe;
        }),
        del: vi.fn((...keys: string[]) => {
          commands.push(() => {
            for (const key of keys.flat()) {
              store.delete(kp(key));
            }
            return [null, keys.flat().length];
          });
          return pipe;
        }),
        unlink: vi.fn((...keys: string[]) => {
          commands.push(() => {
            for (const key of keys.flat()) {
              store.delete(kp(key));
            }
            return [null, keys.flat().length];
          });
          return pipe;
        }),
        exec: vi.fn(async () => {
          return commands.map((cmd) => cmd());
        }),
      };
      return pipe;
    }),
  } as unknown as Redis;
}

describe("RedisAdapter", () => {
  let mockRedis: Redis;
  let adapter: RedisAdapter;

  beforeEach(() => {
    mockRedis = createMockRedis();
    adapter = new RedisAdapter({ client: mockRedis });
  });

  describe("name", () => {
    it('should return "redis"', () => {
      expect(adapter.name).toBe("redis");
    });
  });

  describe("get", () => {
    it("should return null on cache miss", async () => {
      const result = await adapter.get("nonexistent");
      expect(result).toBeNull();
    });

    it("should return CacheEntry on cache hit", async () => {
      const entry = JSON.stringify({ value: "hello", expiresAt: null });
      (mockRedis.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce(entry);

      const result = await adapter.get<string>("key1");
      expect(result).not.toBeNull();
      expect(result!.value).toBe("hello");
      expect(result!.expiresAt).toBeNull();
    });

    it("should deserialize JSON-stored CacheEntry", async () => {
      const expiresAt = Date.now() + 60000;
      const entry = JSON.stringify({ value: { foo: "bar" }, expiresAt });
      (mockRedis.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce(entry);

      const result = await adapter.get<{ foo: string }>("key1");
      expect(result!.value).toEqual({ foo: "bar" });
      expect(result!.expiresAt).toBe(expiresAt);
    });

    it("returns null on corrupt JSON without deleting the key", async () => {
      await mockRedis.set("bad", "{not json");
      const result = await adapter.get("bad");
      expect(result).toBeNull();
      // Reads must not delete: it would race a concurrent writer, and with an
      // empty prefix it would reach keys this adapter does not own.
      expect(mockRedis.del).not.toHaveBeenCalled();
    });

    it("returns null for an entry whose embedded expiresAt has passed, without deleting it", async () => {
      await mockRedis.set(
        "k",
        JSON.stringify({ value: "v", expiresAt: Date.now() - 1000 }),
      );
      expect(await adapter.get("k")).toBeNull();
      // The envelope check is a clock-skew backstop; Redis owns the real
      // expiry, so a fast-clocked reader must not evict for everyone else.
      expect(mockRedis.del).not.toHaveBeenCalled();
    });
  });

  describe("malformed envelopes", () => {
    it.each([
      ["JSON null", "null"],
      ["an empty object", "{}"],
      ["a missing value", '{"expiresAt":null}'],
      ["a string expiresAt", '{"value":1,"expiresAt":"soon"}'],
    ])("get treats %s as a miss", async (_label, raw) => {
      await mockRedis.set("k", raw);
      await expect(adapter.get("k")).resolves.toBeNull();
    });

    it("mget skips a JSON null payload without losing the rest of the batch", async () => {
      await adapter.set("good", "v1");
      await mockRedis.set("bad", "null");
      const result = await adapter.mget<string>(["good", "bad"]);
      expect(result.get("good")?.value).toBe("v1");
      expect(result.has("bad")).toBe(false);
    });

    it("reads a value that serializes to nothing as a miss, not an undefined hit", async () => {
      await adapter.set("k", { toJSON: () => undefined });
      await expect(adapter.get("k")).resolves.toBeNull();
    });
  });

  describe("set", () => {
    it("should store JSON-serialized CacheEntry without TTL", async () => {
      await adapter.set("key1", "value1");
      expect(mockRedis.set).toHaveBeenCalledWith(
        "key1",
        expect.stringContaining('"value":"value1"'),
      );
    });

    it("should use PSETEX when TTL is provided", async () => {
      await adapter.set("key1", "value1", 5000);
      expect(mockRedis.psetex).toHaveBeenCalledWith(
        "key1",
        5000,
        expect.stringContaining('"value":"value1"'),
      );
    });

    it("should serialize complex objects", async () => {
      await adapter.set("key1", { nested: { data: [1, 2] } });
      const call = (mockRedis.set as ReturnType<typeof vi.fn>).mock.calls[0];
      const stored = JSON.parse(call[1] as string);
      expect(stored.value).toEqual({ nested: { data: [1, 2] } });
    });

    it("rounds fractional ttlMs up to an integer for PSETEX", async () => {
      await adapter.set("k", "v", 1500.5);
      expect(mockRedis.psetex).toHaveBeenCalledWith(
        "k",
        1501,
        expect.any(String),
      );
    });
  });

  describe("delete", () => {
    it("should call del on the redis client", async () => {
      await adapter.delete("key1");
      expect(mockRedis.del).toHaveBeenCalledWith("key1");
    });
  });

  describe("clear", () => {
    it("should scan for keys matching the prefix and delete them", async () => {
      const prefixed = new RedisAdapter({ client: mockRedis, prefix: "app:" });
      await prefixed.clear();
      expect(mockRedis.scan).toHaveBeenCalled();
    });

    it("refuses to clear when no prefix is configured", async () => {
      await expect(adapter.clear()).rejects.toThrow(/no prefix is configured/);
      expect(mockRedis.scan).not.toHaveBeenCalled();
    });

    it("refuses to flushAll when no prefix is configured", async () => {
      await expect(adapter.flushAll()).rejects.toThrow(
        /no prefix is configured/,
      );
      expect(mockRedis.scan).not.toHaveBeenCalled();
    });

    it("clears an unprefixed adapter when explicitly opted in", async () => {
      const optedIn = new RedisAdapter({
        client: mockRedis,
        allowUnprefixedClear: true,
      });
      await expect(optedIn.clear()).resolves.toBeUndefined();
      expect(mockRedis.scan).toHaveBeenCalled();
    });
  });

  describe("defaultTtlMs", () => {
    it("should use defaultTtlMs when no ttlMs is passed to set", async () => {
      const a = new RedisAdapter({
        client: mockRedis,
        defaultTtlMs: 5000,
      });

      await a.set("key1", "value1");
      expect(mockRedis.psetex).toHaveBeenCalledWith(
        "key1",
        5000,
        expect.any(String),
      );
      expect(mockRedis.set).not.toHaveBeenCalled();
    });

    it("should use caller-provided ttlMs over defaultTtlMs", async () => {
      const a = new RedisAdapter({
        client: mockRedis,
        defaultTtlMs: 5000,
      });

      await a.set("key1", "value1", 60000);
      // explicit 60000ms wins over defaultTtlMs 5000ms
      expect(mockRedis.psetex).toHaveBeenCalledWith(
        "key1",
        60000,
        expect.any(String),
      );
    });

    it("should cap ttlMs at maxTtlMs", async () => {
      const a = new RedisAdapter({
        client: mockRedis,
        maxTtlMs: 5000,
      });

      await a.set("key1", "value1", 60000);
      expect(mockRedis.psetex).toHaveBeenCalledWith(
        "key1",
        5000,
        expect.any(String),
      );
    });

    it("should fall back to caller ttlMs when no defaultTtlMs", async () => {
      await adapter.set("key1", "value1", 3000);
      expect(mockRedis.psetex).toHaveBeenCalledWith(
        "key1",
        3000,
        expect.any(String),
      );
    });

    it("should use SET (no expiry) when neither defaultTtlMs nor ttlMs", async () => {
      await adapter.set("key1", "value1");
      expect(mockRedis.set).toHaveBeenCalled();
      expect(mockRedis.psetex).not.toHaveBeenCalled();
    });
  });

  describe("keys", () => {
    it("should use SCAN with prefix pattern", async () => {
      const prefixedAdapter = new RedisAdapter({
        client: mockRedis,
        prefix: "myapp:",
      });
      await prefixedAdapter.keys();
      expect(mockRedis.scan).toHaveBeenCalledWith(
        "0",
        "MATCH",
        "myapp:*",
        "COUNT",
        100,
      );
    });

    it("should strip prefix from returned keys", async () => {
      const prefixedAdapter = new RedisAdapter({
        client: mockRedis,
        prefix: "myapp:",
      });
      (mockRedis.scan as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        "0",
        ["myapp:key1", "myapp:key2"],
      ]);
      const result = await prefixedAdapter.keys();
      expect(result).toEqual(["key1", "key2"]);
    });
  });

  describe("mget", () => {
    it("should use pipeline for batch get", async () => {
      await adapter.set("a", "val-a");
      await adapter.set("b", "val-b");
      const result = await adapter.mget<string>(["a", "b"]);
      expect(result.size).toBe(2);
      expect(mockRedis.pipeline).toHaveBeenCalled();
    });

    it("should return empty Map for empty keys", async () => {
      const result = await adapter.mget([]);
      expect(result.size).toBe(0);
    });

    it("skips corrupt JSON entries in mget instead of throwing", async () => {
      await adapter.set("good", "v1");
      await mockRedis.set("bad", "{not json");
      const result = await adapter.mget(["good", "bad"]);
      expect(result.get("good")?.value).toBe("v1");
      expect(result.has("bad")).toBe(false);
    });

    it("skips a corrupt entry in the middle of a batch without deleting it", async () => {
      await adapter.set("a", "v1");
      await mockRedis.set("b", "{not json");
      await adapter.set("c", "v3");
      const result = await adapter.mget(["a", "b", "c"]);
      expect(result.get("a")?.value).toBe("v1");
      expect(result.has("b")).toBe(false);
      expect(result.get("c")?.value).toBe("v3");
      expect(mockRedis.del).not.toHaveBeenCalled();
    });

    it("skips entries whose embedded expiresAt has passed", async () => {
      await adapter.set("alive", "v1");
      await mockRedis.set(
        "dead",
        JSON.stringify({ value: "v2", expiresAt: Date.now() - 1000 }),
      );
      const result = await adapter.mget(["alive", "dead"]);
      expect(result.get("alive")?.value).toBe("v1");
      expect(result.has("dead")).toBe(false);
    });

    it("should return successful entries and skip errored pipeline slots", async () => {
      const entry = JSON.stringify({ value: "ok", expiresAt: null });
      const failingRedis = createMockRedis();
      const failingAdapter = new RedisAdapter({ client: failingRedis });
      const origPipeline = failingRedis.pipeline as ReturnType<typeof vi.fn>;
      origPipeline.mockReturnValueOnce({
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([
          [new Error("redis read failed"), null],
          [null, entry],
        ]),
      });
      const result = await failingAdapter.mget<string>(["a", "b"]);
      // "a" errored, "b" succeeded — partial result returned
      expect(result.has("a")).toBe(false);
      expect(result.get("b")!.value).toBe("ok");
    });

    it("should reject when every pipeline slot errored", async () => {
      const failingRedis = createMockRedis();
      const failingAdapter = new RedisAdapter({ client: failingRedis });
      const origPipeline = failingRedis.pipeline as ReturnType<typeof vi.fn>;
      origPipeline.mockReturnValueOnce({
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([
          [new Error("redis read failed"), null],
          [new Error("redis read failed"), null],
        ]),
      });
      await expect(failingAdapter.mget(["a", "b"])).rejects.toThrow(
        "2 Redis pipeline command(s) failed",
      );
    });
  });

  describe("mset", () => {
    it("should use pipeline for batch set", async () => {
      await adapter.mset([
        { key: "a", value: 1 },
        { key: "b", value: 2 },
      ]);
      expect(mockRedis.pipeline).toHaveBeenCalled();
    });

    it("should skip entries with ttlMs <= 0", async () => {
      await adapter.mset([
        { key: "a", value: 1, ttlMs: 0 },
        { key: "b", value: 2 },
      ]);
      const result = await adapter.mget<number>(["a", "b"]);
      expect(result.has("a")).toBe(false);
      expect(result.get("b")!.value).toBe(2);
    });

    it("should not execute the pipeline when every entry is skipped", async () => {
      const pipe = mockRedis.pipeline();
      (mockRedis.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        pipe,
      );
      await adapter.mset([
        { key: "a", value: undefined },
        { key: "b", value: undefined },
      ]);
      expect(pipe.exec).not.toHaveBeenCalled();
    });

    it("should queue a DEL for each already-expired entry", async () => {
      const pipe = mockRedis.pipeline();
      (mockRedis.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        pipe,
      );
      await adapter.mset([
        { key: "a", value: 1, ttlMs: 0 },
        { key: "b", value: 2, ttlMs: -5 },
      ]);
      expect(pipe.del).toHaveBeenCalledTimes(2);
      expect(pipe.exec).toHaveBeenCalledOnce();
    });

    it("should throw when pipeline returns command errors", async () => {
      const failingRedis = createMockRedis();
      const failingAdapter = new RedisAdapter({ client: failingRedis });
      const origPipeline = failingRedis.pipeline as ReturnType<typeof vi.fn>;
      origPipeline.mockReturnValueOnce({
        set: vi.fn().mockReturnThis(),
        psetex: vi.fn().mockReturnThis(),
        exec: vi
          .fn()
          .mockResolvedValue([[new Error("redis write failed"), null]]),
      });
      await expect(
        failingAdapter.mset([{ key: "a", value: 1 }]),
      ).rejects.toThrow("pipeline command(s) failed");
    });

    it("should be a no-op for empty entries", async () => {
      await adapter.mset([]);
      // pipeline should not be called for empty entries
    });

    it("should cap ttlMs at maxTtlMs in mset pipeline", async () => {
      const cappedAdapter = new RedisAdapter({
        client: mockRedis,
        maxTtlMs: 5000,
      });
      const pipe = mockRedis.pipeline();
      (mockRedis.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        pipe,
      );
      await cappedAdapter.mset([{ key: "k", value: "v", ttlMs: 60_000 }]);
      expect(pipe.psetex).toHaveBeenCalledWith("k", 5000, expect.any(String));
    });

    it("rounds fractional ttlMs up to an integer in mset pipeline", async () => {
      const pipe = mockRedis.pipeline();
      (mockRedis.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        pipe,
      );
      await adapter.mset([{ key: "k", value: "v", ttlMs: 1500.5 }]);
      expect(pipe.psetex).toHaveBeenCalledWith("k", 1501, expect.any(String));
    });
  });

  describe("mdel", () => {
    it("should UNLINK all prefixed keys", async () => {
      const prefixedAdapter = new RedisAdapter({
        client: mockRedis,
        prefix: "ns:",
      });
      await mockRedis.set("ns:a", "1");
      await mockRedis.set("ns:b", "2");
      await prefixedAdapter.mdel(["a", "b"]);
      const pipe = (mockRedis.pipeline as ReturnType<typeof vi.fn>).mock
        .results[0].value as { unlink: ReturnType<typeof vi.fn> };
      expect(pipe.unlink).toHaveBeenCalledWith("ns:a", "ns:b");
      expect(await mockRedis.get("ns:a")).toBeNull();
    });

    it("splits large deletes into bounded UNLINK commands", async () => {
      const keys = Array.from({ length: 1201 }, (_, i) => `k${String(i)}`);
      await adapter.mdel(keys);
      const pipe = (mockRedis.pipeline as ReturnType<typeof vi.fn>).mock
        .results[0].value as { unlink: ReturnType<typeof vi.fn> };
      expect(pipe.unlink.mock.calls.map((c) => c.length)).toEqual([
        500, 500, 201,
      ]);
      expect(mockRedis.del).not.toHaveBeenCalled();
    });

    it("rejects when a delete batch fails", async () => {
      (mockRedis.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce({
        unlink: vi.fn().mockReturnThis(),
        exec: vi.fn(async () => [[new Error("READONLY"), null]]),
      });
      await expect(adapter.mdel(["a"])).rejects.toThrow(AggregateError);
    });

    it("should be a no-op for empty keys", async () => {
      await adapter.mdel([]);
    });
  });

  describe("flushAll", () => {
    it("should delete only keys under the adapter prefix, never call flushdb", async () => {
      const prefixed = new RedisAdapter({ client: mockRedis, prefix: "app:" });
      await prefixed.set("k1", "v1");
      await mockRedis.set("other:k", "untouched");

      await prefixed.flushAll();

      expect(mockRedis.flushdb).not.toHaveBeenCalled();
      expect(await prefixed.get("k1")).toBeNull();
      expect(await mockRedis.get("other:k")).toBe("untouched");
    });
  });

  describe("glob escaping", () => {
    it("escapes glob metacharacters in the prefix for clear()", async () => {
      const adapter = new RedisAdapter({ client: mockRedis, prefix: "a*b:" });
      await adapter.set("k", "v");
      await adapter.clear();
      const scanCalls = (mockRedis.scan as ReturnType<typeof vi.fn>).mock.calls;
      expect(scanCalls[0][2]).toBe("a\\*b:*");
    });
  });

  describe("prefix support", () => {
    it("should prepend prefix to all keys", async () => {
      const prefixedAdapter = new RedisAdapter({
        client: mockRedis,
        prefix: "myapp:",
      });

      await prefixedAdapter.set("key1", "value1");
      expect(mockRedis.set).toHaveBeenCalledWith(
        "myapp:key1",
        expect.any(String),
      );
    });

    it("should prepend prefix when getting", async () => {
      const prefixedAdapter = new RedisAdapter({
        client: mockRedis,
        prefix: "cache:",
      });

      await prefixedAdapter.get("key1");
      expect(mockRedis.get).toHaveBeenCalledWith("cache:key1");
    });

    it("should prepend prefix when deleting", async () => {
      const prefixedAdapter = new RedisAdapter({
        client: mockRedis,
        prefix: "cache:",
      });

      await prefixedAdapter.delete("key1");
      expect(mockRedis.del).toHaveBeenCalledWith("cache:key1");
    });
  });

  describe("client-level keyPrefix", () => {
    let prefixedClient: Redis;
    let a: RedisAdapter;

    beforeEach(async () => {
      prefixedClient = createMockRedis("app:");
      a = new RedisAdapter({ client: prefixedClient, prefix: "cache:" });
      await a.set("k1", "v1");
      await a.set("k2", "v2");
      // A key outside the adapter prefix, behind the same client prefix.
      await prefixedClient.set("other", "x");
    });

    it("keys() finds entries stored behind the client prefix", async () => {
      expect((await a.keys()).sort()).toEqual(["k1", "k2"]);
      const scanCalls = (prefixedClient.scan as ReturnType<typeof vi.fn>).mock
        .calls;
      expect(scanCalls[0][2]).toBe("app:cache:*");
    });

    it("clear() deletes them without double-prefixing", async () => {
      await a.clear();
      expect(await a.get("k1")).toBeNull();
      expect(await a.get("k2")).toBeNull();
      expect(await a.keys()).toEqual([]);
      expect(await prefixedClient.get("other")).toBe("x");
    });

    it("treats the client prefix as scoping clear() without an adapter prefix", async () => {
      const unprefixed = new RedisAdapter({ client: prefixedClient });
      await unprefixed.clear();
      expect(await prefixedClient.get("other")).toBeNull();
    });
  });

  describe("clear() on a large keyspace", () => {
    it("deletes each SCAN page as it arrives", async () => {
      const prefixed = new RedisAdapter({ client: mockRedis, prefix: "p:" });
      const scan = mockRedis.scan as ReturnType<typeof vi.fn>;
      scan
        .mockResolvedValueOnce(["7", ["p:a", "p:b"]])
        .mockResolvedValueOnce(["0", ["p:c"]]);
      await prefixed.clear();
      const pipelines = (mockRedis.pipeline as ReturnType<typeof vi.fn>).mock
        .results as Array<{ value: { unlink: ReturnType<typeof vi.fn> } }>;
      expect(pipelines.map((r) => r.value.unlink.mock.calls)).toEqual([
        [["p:a", "p:b"]],
        [["p:c"]],
      ]);
    });
  });
});
