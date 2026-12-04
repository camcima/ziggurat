import { describe, it, expect, beforeEach } from "vitest";
import { BaseCacheAdapter } from "../../src/base-cache-adapter.js";
import type { CacheEntry } from "../../src/types.js";

class InMemoryAdapter extends BaseCacheAdapter {
  readonly name = "in-memory";
  private store = new Map<
    string,
    { value: unknown; expiresAt: number | null }
  >();

  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const item = this.store.get(key);
    if (!item) return null;
    if (item.expiresAt !== null && item.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return { value: item.value as T, expiresAt: item.expiresAt };
  }

  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    this.store.set(key, {
      value,
      expiresAt: ttlMs ? Date.now() + ttlMs : null,
    });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async clear(): Promise<void> {
    this.store.clear();
  }
}

class FailingAdapter extends BaseCacheAdapter {
  readonly name = "failing";

  async get<T>(_key: string): Promise<CacheEntry<T> | null> {
    throw new Error("get failed");
  }

  async set(): Promise<void> {
    throw new Error("set failed");
  }

  async delete(): Promise<void> {
    throw new Error("delete failed");
  }

  async clear(): Promise<void> {
    throw new Error("clear failed");
  }
}

describe("BaseCacheAdapter default implementations", () => {
  let adapter: InMemoryAdapter;

  beforeEach(() => {
    adapter = new InMemoryAdapter();
  });

  describe("has", () => {
    it("should return false for missing key", async () => {
      expect(await adapter.has("nope")).toBe(false);
    });

    it("should return true for existing key", async () => {
      await adapter.set("a", 1);
      expect(await adapter.has("a")).toBe(true);
    });
  });

  describe("getTtl", () => {
    it("should return missing for nonexistent key", async () => {
      expect(await adapter.getTtl("nope")).toEqual({ kind: "missing" });
    });

    it("should return permanent for key without TTL", async () => {
      await adapter.set("a", 1);
      expect(await adapter.getTtl("a")).toEqual({ kind: "permanent" });
    });

    it("should return expiring with remaining ttlMs for key with TTL", async () => {
      await adapter.set("a", 1, 60_000);
      const result = await adapter.getTtl("a");
      expect(result.kind).toBe("expiring");
      if (result.kind === "expiring") {
        expect(result.ttlMs).toBeGreaterThan(0);
        expect(result.ttlMs).toBeLessThanOrEqual(60_000);
      }
    });
  });

  describe("keys", () => {
    it("should throw by default with adapter name in message", async () => {
      await expect(adapter.keys()).rejects.toThrow(
        "in-memory does not support key enumeration",
      );
    });
  });

  describe("flushAll", () => {
    it("should delegate to clear()", async () => {
      await adapter.set("a", 1);
      await adapter.set("b", 2);
      await adapter.flushAll();
      expect(await adapter.get("a")).toBeNull();
      expect(await adapter.get("b")).toBeNull();
    });
  });

  describe("mget", () => {
    it("should return entries for hits and omit misses", async () => {
      await adapter.set("a", 1);
      const result = await adapter.mget<number>(["a", "missing"]);
      expect(result.get("a")!.value).toBe(1);
      expect(result.has("missing")).toBe(false);
    });
  });

  describe("mset", () => {
    it("should store multiple entries", async () => {
      await adapter.mset([
        { key: "a", value: 1 },
        { key: "b", value: 2 },
      ]);
      expect((await adapter.get<number>("a"))!.value).toBe(1);
      expect((await adapter.get<number>("b"))!.value).toBe(2);
    });
  });

  describe("mdel", () => {
    it("should delete multiple keys", async () => {
      await adapter.set("a", 1);
      await adapter.set("b", 2);
      await adapter.mdel(["a", "b"]);
      expect(await adapter.get("a")).toBeNull();
      expect(await adapter.get("b")).toBeNull();
    });
  });
});

describe("TTL resolution (defaultTtlMs / maxTtlMs)", () => {
  class TtlProbeAdapter extends BaseCacheAdapter {
    readonly name = "ttl-probe";
    lastTtl: number | undefined = -999;
    async get<T>(): Promise<CacheEntry<T> | null> {
      return null;
    }
    async set<T>(_key: string, _value: T, ttlMs?: number): Promise<void> {
      this.lastTtl = this.resolveTtl(ttlMs);
    }
    async delete(): Promise<void> {}
    async clear(): Promise<void> {}
  }

  it("uses explicit ttlMs when both ttlMs and defaultTtlMs are set", async () => {
    const a = new TtlProbeAdapter({ defaultTtlMs: 60_000 });
    await a.set("k", "v", 5_000);
    expect(a.lastTtl).toBe(5_000);
  });
  it("falls back to defaultTtlMs when ttlMs is omitted", async () => {
    const a = new TtlProbeAdapter({ defaultTtlMs: 60_000 });
    await a.set("k", "v");
    expect(a.lastTtl).toBe(60_000);
  });
  it("returns undefined (permanent) when neither is set", async () => {
    const a = new TtlProbeAdapter();
    await a.set("k", "v");
    expect(a.lastTtl).toBeUndefined();
  });
  it("caps explicit ttlMs at maxTtlMs", async () => {
    const a = new TtlProbeAdapter({ maxTtlMs: 30_000 });
    await a.set("k", "v", 600_000);
    expect(a.lastTtl).toBe(30_000);
  });
  it("does not raise short ttlMs to maxTtlMs", async () => {
    const a = new TtlProbeAdapter({ maxTtlMs: 30_000 });
    await a.set("k", "v", 1_000);
    expect(a.lastTtl).toBe(1_000);
  });
  it("bounds permanent entries at maxTtlMs", async () => {
    const a = new TtlProbeAdapter({ maxTtlMs: 30_000 });
    await a.set("k", "v");
    expect(a.lastTtl).toBe(30_000);
  });
  it("caps defaultTtlMs at maxTtlMs", async () => {
    const a = new TtlProbeAdapter({ defaultTtlMs: 60_000, maxTtlMs: 30_000 });
    await a.set("k", "v");
    expect(a.lastTtl).toBe(30_000);
  });
  it("rejects NaN ttlMs", async () => {
    const a = new TtlProbeAdapter();
    await expect(a.set("k", "v", NaN)).rejects.toThrow(/finite/);
  });
  it("rejects Infinity ttlMs", async () => {
    const a = new TtlProbeAdapter();
    await expect(a.set("k", "v", Infinity)).rejects.toThrow(/finite/);
  });
  it("still treats negative finite ttlMs as already expired (no throw)", async () => {
    const a = new TtlProbeAdapter();
    await expect(a.set("k", "v", -1000)).resolves.toBeUndefined();
    expect(a.lastTtl).toBe(-1000);
  });

  describe("constructor validation", () => {
    it("throws when maxTtlMs is NaN", () => {
      expect(() => new TtlProbeAdapter({ maxTtlMs: NaN })).toThrow(
        "maxTtlMs must be a finite, positive number of milliseconds",
      );
    });

    it("throws when maxTtlMs is Infinity", () => {
      expect(() => new TtlProbeAdapter({ maxTtlMs: Infinity })).toThrow(
        "maxTtlMs must be a finite, positive number of milliseconds",
      );
    });

    it("throws when defaultTtlMs is negative", () => {
      expect(() => new TtlProbeAdapter({ defaultTtlMs: -1 })).toThrow(
        "defaultTtlMs must be a finite, positive number of milliseconds",
      );
    });

    // A zero cap or default would silently drop every write it applies to.
    it("throws when maxTtlMs is 0", () => {
      expect(() => new TtlProbeAdapter({ maxTtlMs: 0 })).toThrow(
        "maxTtlMs must be a finite, positive number of milliseconds",
      );
    });

    it("throws when defaultTtlMs is 0", () => {
      expect(() => new TtlProbeAdapter({ defaultTtlMs: 0 })).toThrow(
        "defaultTtlMs must be a finite, positive number of milliseconds",
      );
    });
  });
});

describe("BaseCacheAdapter batch error propagation", () => {
  const adapter = new FailingAdapter();

  it("mget should reject when every get fails", async () => {
    // A total read failure must not look like a batch of misses: rejecting
    // lets CacheManager report the layer error and fall through.
    const rejection = adapter.mget(["a", "b"]);
    await expect(rejection).rejects.toBeInstanceOf(AggregateError);
    await expect(rejection).rejects.toThrow(/2 key read\(s\) failed/);
  });

  it("mget should return a partial result when only some gets fail", async () => {
    // Reads degrade to partial results so one bad key cannot cost the caller
    // the whole batch — and, through CacheManager, the whole layer.
    class PartlyFailingAdapter extends FailingAdapter {
      override async get<T>(key: string): Promise<CacheEntry<T> | null> {
        if (key === "bad") throw new Error("get failed");
        return { value: key as T, expiresAt: null };
      }
    }
    const result = await new PartlyFailingAdapter().mget<string>([
      "good",
      "bad",
    ]);
    expect(result.get("good")?.value).toBe("good");
    expect(result.has("bad")).toBe(false);
  });

  it("mget of no keys should resolve empty", async () => {
    await expect(adapter.mget([])).resolves.toEqual(new Map());
  });

  it("mset should reject when underlying set calls fail", async () => {
    await expect(adapter.mset([{ key: "a", value: 1 }])).rejects.toThrow(
      "set failed",
    );
  });

  it("mdel should reject when underlying delete calls fail", async () => {
    await expect(adapter.mdel(["a"])).rejects.toThrow("delete failed");
  });

  it("flushAll should reject when clear fails", async () => {
    await expect(adapter.flushAll()).rejects.toThrow("clear failed");
  });

  it("has should reject when get fails", async () => {
    await expect(adapter.has("a")).rejects.toThrow("get failed");
  });

  it("getTtl should reject when get fails", async () => {
    await expect(adapter.getTtl("a")).rejects.toThrow("get failed");
  });
});

/** Records how many backend operations run at once. */
class ConcurrencyProbeAdapter extends InMemoryAdapter {
  inFlight = 0;
  maxInFlight = 0;
  failKey: string | undefined;

  constructor(limit?: number) {
    super();
    if (limit !== undefined) this.batchConcurrency = limit;
  }

  private async track<R>(key: string, op: () => Promise<R>): Promise<R> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (key === this.failKey) throw new Error(`failed: ${key}`);
      return await op();
    } finally {
      this.inFlight--;
    }
  }

  override async get<T>(key: string): Promise<CacheEntry<T> | null> {
    return this.track(key, () => super.get<T>(key));
  }

  override async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    return this.track(key, () => super.set(key, value, ttlMs));
  }

  override async delete(key: string): Promise<void> {
    return this.track(key, () => super.delete(key));
  }
}

describe("BaseCacheAdapter batch concurrency", () => {
  const keys = Array.from({ length: 20 }, (_, i) => `k${String(i)}`);

  it("mset runs at most batchConcurrency writes at once", async () => {
    const a = new ConcurrencyProbeAdapter(4);
    await a.mset(keys.map((key) => ({ key, value: key })));
    expect(a.maxInFlight).toBe(4);
    expect((await a.mget(keys)).size).toBe(20);
  });

  it("mget runs at most batchConcurrency reads at once", async () => {
    const a = new ConcurrencyProbeAdapter(4);
    await a.mset(keys.map((key) => ({ key, value: key })));
    a.maxInFlight = 0;
    const result = await a.mget(keys);
    expect(a.maxInFlight).toBe(4);
    expect(result.size).toBe(20);
  });

  it("mdel runs at most batchConcurrency deletes at once", async () => {
    const a = new ConcurrencyProbeAdapter(4);
    await a.mset(keys.map((key) => ({ key, value: key })));
    a.maxInFlight = 0;
    await a.mdel(keys);
    expect(a.maxInFlight).toBe(4);
    expect((await a.mget(keys)).size).toBe(0);
  });

  it("bounds a large batch by default", async () => {
    const a = new ConcurrencyProbeAdapter();
    const many = Array.from({ length: 1000 }, (_, i) => `m${String(i)}`);
    await a.mget(many);
    expect(a.maxInFlight).toBeGreaterThan(1);
    expect(a.maxInFlight).toBeLessThanOrEqual(64);
  });

  it("mset still attempts every entry when one fails, then rejects", async () => {
    const a = new ConcurrencyProbeAdapter(4);
    a.failKey = "k3";
    await expect(
      a.mset(keys.map((key) => ({ key, value: key }))),
    ).rejects.toThrow("failed: k3");
    expect((await a.mget(keys)).size).toBe(19);
  });
});

describe("BaseCacheAdapter dispose", () => {
  it("is a no-op by default", async () => {
    await expect(new InMemoryAdapter().dispose()).resolves.toBeUndefined();
  });
});
