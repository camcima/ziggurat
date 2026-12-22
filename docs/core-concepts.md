# Core Concepts

## Layers

Ziggurat models your cache as an ordered stack of **layers**. Each layer is a `CacheAdapter` — a storage backend implementing the full adapter interface.

```
┌─────────────────────┐
│   L1: MemoryAdapter  │  ← Fastest (in-process, ~0ms)
├─────────────────────┤
│   L2: RedisAdapter   │  ← Shared (network, ~1-5ms)
├─────────────────────┤
│   L3: Your Adapter   │  ← Any CacheAdapter implementation
└─────────────────────┘
```

Layers are passed as an ordered array to the `CacheManager`. The first layer is the fastest and most local; deeper layers are progressively slower but may be shared across processes or machines.

```ts
const cache = new CacheManager({
  layers: [l1, l2, l3], // checked in this order
});
```

## Reads: Sequential Lookup

When you call `cache.get(key)` or `cache.wrap(key, factory)`, the CacheManager queries layers **sequentially**, starting from L1:

1. Check L1. If found → return the value.
2. Check L2. If found → return the value and **backfill** L1.
3. Check L3. If found → return the value and **backfill** L1 and L2.
4. If no layer has the value → return `null` (or call the factory for `wrap`).

This means the first layer to contain the value wins. Deeper layers are only queried on a miss.

## Namespace

The `namespace` option on `CacheManager` prefixes all keys with `namespace:`. This provides logical grouping without polluting your key strings:

```ts
const userCache = new CacheManager({
  namespace: 'users',
  layers: [memory, redis],
});

// cache.set("42", data) → stored as "users:42"
// cache.get("42")       → looks up "users:42"
```

Different CacheManagers with different namespaces sharing the same adapters won't collide — `users:42` and `products:42` are distinct keys.

Namespaces are joined with `:` and not escaped: namespace `"a"` + key `"b:c"` produces the same stored key as namespace `"a:b"` + key `"c"`, and a manager with namespace `"user"` and key `"profile:7"` shares an entry with an un-namespaced manager's `"user:profile:7"`. Avoid `:` in namespace values, and don't mix namespaced and un-namespaced managers on one backend.

Keys are stored exactly as given, so **encode untrusted fragments** before building a key from them. With `` `search:${query}:page:${page}` ``, a `query` of `"x:page:1"` and a `page` of `"2"` collide with `query` `"x"`, `page` `"1:page:2"`, and the second caller is served the first caller's result. Encode each caller-supplied fragment (`encodeURIComponent` escapes `:`), or hash it, so distinct inputs cannot produce the same key. Hashing also keeps keys under backend limits such as memcached's 250 bytes.

## Backfill

When a value is found in a lower layer (e.g., L2), the CacheManager automatically **backfills** all higher layers (e.g., L1) so subsequent reads are served from the fastest layer.

Each target layer applies its own TTL policy to the copy it receives, capped by whatever life the source entry has left:

- Target has a `defaultTtlMs` → the copy gets `min(defaultTtlMs, source's remaining TTL)`.
- Target has no `defaultTtlMs` → the copy gets the source's remaining TTL.
- Source entry is permanent → the target applies its own policy with nothing to cap it.
- A target's `maxTtlMs` caps the result either way.
- A source layer's `maxTtlMs` also caps the remaining lifetime.

The remaining lifetime is read from the `expiresAt` recorded in the entry, not from the backend's own TTL. On a shared store, other writers set that value, and a writer whose clock runs fast records an expiry later than the real one. Give the memory layer a `maxTtlMs` (or `defaultTtlMs`), or set `maxTtlMs` on the shared layer, so a backfilled copy is bounded no matter what the entry claims.

So L1 keeps its own staleness budget rather than inheriting L2's, and a backfilled copy does not outlive the entry it was copied from. In a three-layer stack each target is computed independently — an L3 hit can backfill L1 with 10s and L2 with 60s from the same read.

### Backfill Modes

By default, backfill is **asynchronous** — the value is returned immediately while backfill happens in the background. This minimizes response latency.

```ts
// Default: async backfill (fire-and-forget)
const cache = new CacheManager({
  layers: [l1, l2],
});
```

Set `syncBackfill: true` to wait for backfill to complete before returning. This guarantees that higher layers are populated before your code continues, which can be useful for testing or consistency-sensitive scenarios.

```ts
// Sync backfill: waits for L1 to be populated before returning
const cache = new CacheManager({
  layers: [l1, l2],
  syncBackfill: true,
});
```

## Writes: All Layers

`set` and `delete` operate on **all layers** simultaneously using `Promise.allSettled`. Cross-layer operations are **best-effort, not atomic** — there is no distributed transaction across independent backends. If one layer fails, the operation still completes on the others, which may leave layers temporarily inconsistent until the next write reconciles them.

```ts
// Writes to L1 AND L2
await cache.set('key', value, 60_000);

// Deletes from L1 AND L2
await cache.delete('key');
```

## Layer Access

The `CacheManager` orchestrates keyed operations (`get`, `set`, `delete`, `wrap`, `mget`, `mset`, `mdel`, `has`, `getTtl`) across layers. Bulk backend operations like `clear()`, `flushAll()`, and `keys()` are **adapter concerns** — they operate on a single backend with well-defined scope.

Use `getLayers()` to access adapters directly when you need these operations:

```ts
const [l1, l2] = cache.getLayers();

// Clear a specific layer
await l1.clear();

// Clear all layers explicitly (you control the scope)
for (const layer of cache.getLayers()) {
  await layer.clear();
}

// Get keys from a specific layer
const keys = await l2.keys();
```

Adapters returned by `getLayers()` do **not** apply the manager's namespace — they expose their raw API. The array is a new copy on each call; mutations to it do not affect the manager.

## Stampede Protection

### The Problem

When a popular cache key expires, many concurrent requests may all experience a cache miss at the same time. Without protection, all of them hit the underlying data source simultaneously — a **cache stampede** (also called "thundering herd" or "dogpile").

```
Request 1 → cache miss → DB query ─┐
Request 2 → cache miss → DB query ─┤
Request 3 → cache miss → DB query ─┤  All hit the DB at once!
...                                 │
Request N → cache miss → DB query ─┘
```

### The Solution: Request Coalescing

Ziggurat uses **request coalescing** (in-flight deduplication). The first `wrap()` call for a key starts one operation — cache lookup, factory on a miss, cache write — and every later call for the **same key** attaches to that operation until it settles, instead of starting its own lookup.

```
Request 1 → lookup → cache miss → factory() ──→ result ──→ cache + return
Request 2 → [coalesced] ─────────────────────────────→ same result
Request 3 → [coalesced] ─────────────────────────────→ same result
...
Request N → [coalesced] ─────────────────────────────→ same result
```

The factory normally executes **once per manager instance**. All N callers get the same value. Separate `CacheManager` instances — and separate processes — keep separate in-flight maps, so each can run the factory once.

### Configuration

Coalescing is **enabled by default**. You can disable it for debugging or specific use cases:

```ts
const cache = new CacheManager({
  layers: [new MemoryAdapter()],
  stampede: { coalesce: false },
});
```

Every later caller joins the operation in progress however long it has been running, so one factory or layer that hangs holds all of them. Set `stampede.maxJoinAgeMs` to stop joining an operation past a given age; the next caller then starts a new one:

```ts
const cache = new CacheManager({
  layers: [new MemoryAdapter()],
  stampede: { maxJoinAgeMs: 10_000 },
});
```

Callers that had already joined keep waiting for the old operation. Choose a value well above the slowest normal factory run, or concurrent runs become routine.

### Nested `wrap()` calls

A factory may call `wrap()` for another key. If it calls `wrap()` for a key whose operation is, directly or through other factories, waiting for it, joining would be a deadlock. Ziggurat detects that and runs the inner factory directly instead. This covers cycles through several managers, and an overridden `@Cached()` method that calls `super` with the same key.

### Error Propagation

If the factory function throws an error during coalescing — synchronously or by rejecting — the error propagates to **all** coalesced callers. The in-flight entry is cleaned up so subsequent calls trigger a fresh factory invocation.

### Mutations During a `wrap()`

A `set`, `delete`, `mset`, or `mdel` of a key detaches any `wrap()` still in progress for it, whether or not coalescing is enabled. The detached callers still receive the value their factory computed, but that value is **not** written to the cache — it would overwrite the newer mutation — and later callers start a fresh operation instead of joining it.

The same goes for backfills: a `get` or `mget` that overlaps a mutation of a key returns the value it read, but does not copy it into the faster layers.

This ordering is local to one manager. It does not cover:

- a `wrap()` write or a backfill that had already been sent to a layer when the mutation started;
- mutations made by another manager or process sharing the same backend.

Use finite TTLs (`maxTtlMs`) to bound how long such a stale value can survive.

## Freshness Across Processes

Each process has its own `MemoryAdapter`, and nothing tells it when another process changes the shared layers. When process A calls `set` or `delete`, it updates the shared L2 and its own L1 — but process B's L1 keeps serving the old value until that entry expires.

- **Give the memory layer a finite TTL.** Its `defaultTtlMs`/`maxTtlMs` is the upper bound on how stale another process's change can look. An L1 entry with no TTL never refreshes on its own.
- **Need changes visible sooner?** Ziggurat does not broadcast invalidations. Use versioned keys (see [Advanced Usage](advanced-usage.md#versioned-keys)), or publish change events from your application and have every instance call `delete` on the affected keys.

Stampede protection is scoped the same way: each manager coalesces its own callers, so N processes can run the same factory up to N times.

## TTL (Time to Live)

TTL is specified in **milliseconds**. There are two ways to configure it:

### Per-Adapter TTL (Recommended)

Set `defaultTtlMs` on each adapter — the fallback used when a call passes no TTL of its own. This is the recommended approach for multi-layer setups because each layer can have its own expiration policy:

```ts
const cache = new CacheManager({
  layers: [
    new MemoryAdapter({ defaultTtlMs: 30_000 }), // L1: 30s
    new RedisAdapter({ client: redis, defaultTtlMs: 600_000 }), // L2: 10min
  ],
});

// No TTL needed in wrap — adapters handle it
await cache.wrap('key', factory);
```

### Per-Call TTL

You can also pass a TTL directly to `set` or `wrap`. An explicit TTL wins over the adapter's `defaultTtlMs`:

```ts
// Overrides defaultTtlMs on every layer
await cache.set('key', value, 300_000);
await cache.wrap('key', factory, 300_000);
```

### TTL Resolution Order

1. TTL passed via `set`/`wrap` (if given) — wins
2. Adapter's `defaultTtlMs` — fallback when no TTL was passed
3. No TTL — entry never expires

The adapter's `maxTtlMs`, when set, caps whatever the first two steps produce — including otherwise-permanent entries. Use `defaultTtlMs` for "what a layer does when nobody says otherwise" and `maxTtlMs` for "what a layer will never exceed."

Internally, TTL is stored as an absolute Unix timestamp (`expiresAt`) on the `CacheEntry`. Expired entries are lazily cleaned up on the next `get` call.

### Values that are never stored

`set(key, undefined)` and `mset` entries whose value is `undefined` are silently skipped by every adapter — no backend can round-trip `undefined`, so storing it would read back as either a miss or a hit carrying `undefined`, depending on the layer. The write is a no-op: `get`, `has`, `getTtl`, and `keys` all report the key as absent, and an existing value under that key is left untouched rather than being overwritten. No `set` event is emitted either.

So a factory that returns `undefined` for "not found" runs again on every `wrap()`. Return `null` instead: it is stored like any other value.

### Invalid TTLs

A `ttlMs` that is `NaN` or infinite throws a `TypeError` from `set`, `mset` and `wrap`. For no expiration, omit it.

## Observability

The `CacheManager` emits typed events for every operation — hits, misses, errors, backfills, stampede coalescing, and more. Events have **zero cost** when no listeners are attached.

### Subscribing to Events

```ts
const cache = new CacheManager({
  layers: [memory, redis],
});

// Log cache misses
cache.on('miss', (e) => {
  console.log(`Miss: ${e.key} (${e.durationMs.toFixed(1)}ms)`);
});

// Track errors per layer
cache.on('error', (e) => {
  console.error(`Layer ${e.layerName} failed on ${e.operation}:`, e.error);
});

// Monitor completed backfills
cache.on('backfill', (e) => {
  console.log(`Backfill: ${e.key} from ${e.sourceLayerName} → ${e.targetLayerNames.join(', ')}`);
});
```

The `on()` method returns an unsubscribe function:

```ts
const unsub = cache.on('hit', listener);
// ...later
unsub(); // stop listening
```

### OpenTelemetry Integration

The `@ziggurat-cache/otel` package translates cache events into OTel counters and histograms. It only depends on `@opentelemetry/api` (the lightweight API, not the SDK) — your application provides the SDK and exporter.

```ts
import { instrumentCacheManager } from '@ziggurat-cache/otel';

const cleanup = instrumentCacheManager(cache);
// Metrics are now flowing to your OTel backend
```

See the [API Reference](api-reference.md#zigguratolel) for the full list of recorded metrics.

## Error Handling

Ziggurat is designed to be resilient. Cross-layer operations are best-effort, not atomic — there is no distributed transaction across independent backends. Individual layer failures never crash the overall operation:

- **`get`**: If a layer throws during a read, it is skipped and the next layer is queried.
- **`set` / `delete`**: Operations use `Promise.allSettled`, so failures on one layer don't prevent success on others. This can leave layers temporarily inconsistent until the next write reconciles them. Set [`strictWrites`](advanced-usage.md#write-failure-visibility-and-strictwrites) to have failures throw.
- **Backfill failures**: If backfilling a higher layer fails after a lower-layer hit, the value is still returned to the caller.

This means a transient Redis connection error won't prevent your application from serving data from memory — or vice versa.
