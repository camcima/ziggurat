# Advanced Usage

## Multi-Layer Patterns

### Two-Layer (Memory + Redis)

The most common production pattern. Memory serves hot data with sub-millisecond latency; Redis provides shared persistence across instances. Each layer manages its own TTL:

```ts
import { CacheManager, MemoryAdapter } from '@ziggurat-cache/core';
import { RedisAdapter } from '@ziggurat-cache/redis';
import Redis from 'ioredis';

const userCache = new CacheManager({
  namespace: 'users',
  layers: [
    new MemoryAdapter({ defaultTtlMs: 30_000 }), // L1: 30s
    new RedisAdapter({
      client: new Redis(process.env.REDIS_URL),
      prefix: 'myapp:',
      defaultTtlMs: 300_000, // L2: 5min
    }),
  ],
});
```

**How it works**:

- `wrap("42", factory)` → checks memory for `users:42` → checks Redis → calls factory
- On a Redis hit, memory is auto-backfilled with memory's own 30s TTL (capped by whatever life the Redis entry has left)
- On a factory call, memory gets 30s TTL, Redis gets 5min TTL

### Three-Layer (Memory + Redis + Fallback)

For high-availability setups, you can add a third layer as a final fallback:

```ts
const cache = new CacheManager({
  namespace: 'products',
  layers: [
    new MemoryAdapter({ defaultTtlMs: 15_000 }), // L1: 15s
    new RedisAdapter({
      client: primaryRedis,
      prefix: 'app:',
      defaultTtlMs: 300_000,
    }), // L2: 5min
    new RedisAdapter({
      client: fallbackRedis,
      prefix: 'app:',
      defaultTtlMs: 3600_000,
    }), // L3: 1hr
  ],
});
```

## Understanding syncBackfill

When a cache miss in L1 hits in a lower layer, Ziggurat automatically copies ("backfills") the value to higher layers. The `syncBackfill` option controls whether the calling code waits for that backfill to complete.

### Async Backfill (Default)

With `syncBackfill: false` (the default), the value is returned immediately while higher layers are populated in the background via a fire-and-forget promise.

```ts
const cache = new CacheManager({
  layers: [memory, redis],
  // syncBackfill: false — this is the default
});
```

**Trade-off**: A second request arriving before backfill completes will hit L2 again. In practice, this is rare because in-process memory backfill completes in microseconds.

**Best for**: Most production workloads where latency matters more than absolute consistency between layers. Examples:

- Web API endpoints serving user data: the response shouldn't wait for memory backfill when the value was already found in Redis
- High-throughput pipelines where every millisecond counts: the duplicate L2 hit on a rare race is cheaper than always waiting

### Sync Backfill

With `syncBackfill: true`, the `get()` and `mget()` calls await backfill completion before returning. This guarantees that after the call, all higher layers contain the value.

```ts
const cache = new CacheManager({
  layers: [memory, redis],
  syncBackfill: true,
});

// After this line, `memory` is guaranteed to have the value
const entry = await cache.get('key');
```

**Best for** scenarios where layer consistency is critical:

1. **Test suites** — Deterministic behavior makes assertions reliable. Without sync backfill, tests that check L1 state after a get() may see stale results depending on timing.

2. **Read-then-act workflows** — When subsequent logic depends on the value being in L1. For example, a batch job that loads a configuration from Redis and then issues thousands of lookups against it:

```ts
const configCache = new CacheManager({
  layers: [memory, redis],
  syncBackfill: true, // ensure config is in memory before the hot loop
});

const config = await configCache.get('batch-config');
// Memory is guaranteed warm — the next 10,000 get() calls hit L1
for (const item of items) {
  const cfg = await configCache.get('batch-config'); // always L1
  process(item, cfg);
}
```

### Choosing the Right Mode

| Scenario                 | Recommended       | Why                                        |
| ------------------------ | ----------------- | ------------------------------------------ |
| Web API endpoints        | `async` (default) | Lower latency; rare race is acceptable     |
| Background workers       | `async` (default) | Throughput > consistency                   |
| Test suites              | `sync`            | Deterministic assertions                   |
| Read-then-act hot loops  | `sync`            | Avoid repeated L2 hits                     |
| Cache warming on startup | `sync`            | Ensure layers are populated before serving |

## Stampede Protection Patterns

### Default: Coalescing Enabled

With coalescing enabled (the default), concurrent callers share a single factory invocation:

```ts
// 100 concurrent requests, 1 database query
const results = await Promise.all(
  userIds.map((id) => cache.wrap(`user:${id}`, () => db.users.findById(id), 300_000)),
);
```

Note: Coalescing is **per-key**. Different keys run their factories independently in parallel. Only concurrent `wrap()` calls for the **same key** on the **same manager** are coalesced.

### Disabling Coalescing

Disable coalescing when you need each caller to get a fresh factory invocation, such as when debugging or testing concurrent behavior:

```ts
const cache = new CacheManager({
  layers: [new MemoryAdapter()],
  stampede: { coalesce: false },
});
```

### Error Handling Under Coalescing

When a factory throws with coalescing enabled, the error propagates to all coalesced callers:

```ts
const results = await Promise.allSettled(
  Array.from({ length: 10 }, () =>
    cache.wrap('key', async () => {
      throw new Error('DB is down');
    }),
  ),
);

// All 10 promises are rejected with the same error
// The in-flight entry is cleaned up — next call retries the factory
```

## Observability

### Event-Based Monitoring

Every `CacheManager` instance emits typed events with zero overhead when no listeners are attached. Use these to build dashboards, alerting, or custom metrics:

```ts
const cache = new CacheManager({
  layers: [memory, redis],
});

// Track hit rate
let hits = 0;
let misses = 0;
cache.on('hit', () => hits++);
cache.on('miss', () => misses++);

setInterval(() => {
  const total = hits + misses;
  if (total > 0) {
    console.log(`Hit rate: ${((hits / total) * 100).toFixed(1)}%`);
  }
  hits = 0;
  misses = 0;
}, 60_000);
```

### OpenTelemetry Integration

The `@ziggurat-cache/otel` package automatically translates cache events into OTel counters and histograms. It depends only on `@opentelemetry/api` (the lightweight API package) — your application provides the SDK and exporter.

```bash
npm install @ziggurat-cache/otel @opentelemetry/api
```

```ts
import { CacheManager, MemoryAdapter } from '@ziggurat-cache/core';
import { RedisAdapter } from '@ziggurat-cache/redis';
import { instrumentCacheManager } from '@ziggurat-cache/otel';

const cache = new CacheManager({
  layers: [
    new MemoryAdapter({ defaultTtlMs: 30_000 }),
    new RedisAdapter({ client: redis, defaultTtlMs: 300_000 }),
  ],
});

// Start recording — metrics flow to your configured OTel backend
const cleanup = instrumentCacheManager(cache, { meterName: 'my-app' });

// Use cache normally
await cache.wrap('user:42', () => db.users.findById(42));

// On application shutdown
cleanup();
```

This records counters (`ziggurat.cache.hit`, `ziggurat.cache.miss`, `ziggurat.cache.error`, etc.) and histograms (`ziggurat.cache.duration`, `ziggurat.cache.wrap.factory_duration`) with attributes like `cache.layer`, `cache.layer_index` (which tells apart layers of the same type) and `cache.operation`. See the [API Reference](api-reference.md#zigguratolel) for the full list.

### Monitoring Without OTel

If you don't use OpenTelemetry, subscribe to events directly and push to any metrics system:

```ts
// Prometheus via prom-client
import { Counter } from 'prom-client';

const cacheHits = new Counter({
  name: 'cache_hits_total',
  help: 'Cache hits',
  labelNames: ['layer'],
});
const cacheMisses = new Counter({
  name: 'cache_misses_total',
  help: 'Cache misses',
});

cache.on('hit', (e) => cacheHits.inc({ layer: e.layerName }));
cache.on('miss', () => cacheMisses.inc());
```

```ts
// StatsD
import StatsD from 'hot-shots';
const client = new StatsD();

cache.on('hit', (e) => client.increment('cache.hit', { layer: e.layerName }));
cache.on('miss', () => client.increment('cache.miss'));
cache.on('wrap:miss', (e) => client.histogram('cache.factory_duration', e.factoryDurationMs));
```

## Cache Key Design

### Hierarchical Keys

Use colons to create a hierarchy. This makes keys readable and allows pattern-based operations at the Redis level:

```ts
`user:${userId}:profile``user:${userId}:preferences``product:${productId}:details``product:${productId}:reviews:page:${page}`;
```

### Versioned Keys

When your data schema changes, version your cache keys to avoid deserializing stale data:

```ts
const CACHE_VERSION = 'v2';

await cache.wrap(`${CACHE_VERSION}:user:${id}`, () => db.users.findById(id), 300_000);
```

### Dynamic TTL

Vary TTL based on the data characteristics:

```ts
async function getProduct(id: string) {
  const ttl = isHighDemandProduct(id) ? 60_000 : 600_000;
  return cache.wrap(`product:${id}`, () => fetchProduct(id), ttl);
}
```

## Error Resilience

### Layer Failure Recovery

Ziggurat handles layer failures gracefully. If Redis goes down, memory still serves cached data and new misses go straight to the factory:

```
Normal:   get(L1) → miss → get(L2) → miss → factory → set(L1, L2)
Redis down: get(L1) → miss → get(L2) → ERROR → skip → factory → set(L1, L2*)

* L2 set silently fails via Promise.allSettled
```

When Redis recovers, new factory results are written to both layers again. There's no manual intervention needed.

This covers layers that **fail**. A layer that **hangs** is different: Ziggurat has no per-operation deadline of its own, so a read that never settles blocks the fall-through to the next layer, and a write that never settles holds `wrap()` (with the default `wrapWrites: "await"`) and every caller coalesced onto it. Give every backend client a timeout so a stall becomes a failure — see the [Redis](redis-adapter.md#set-a-command-timeout) and [Memcache](memcache-adapter.md#client-timeouts) adapter guides.

### Graceful Degradation Pattern

For critical paths, you can wrap the entire cache call in a try-catch and fall back to a direct fetch:

```ts
async function getUserProfile(id: string) {
  try {
    return await cache.wrap(`user:${id}`, () => db.users.findById(id), 300_000);
  } catch (error) {
    // Factory itself failed (not a cache issue)
    logger.error('Failed to fetch user profile', { id, error });
    throw error;
  }
}
```

## Write-failure visibility and strictWrites

By default, `set`/`mset`/`delete`/`mdel` never throw — a layer failure (or even all layers failing) is only observable through `"error"` events, so register an error listener in production. To make a **total** write failure throw instead, enable strict writes:

```ts
const cache = new CacheManager({ layers, strictWrites: true });
// throws AggregateError if every layer rejects the write
```

`strictWrites` applies to direct `set`/`mset`/`delete`/`mdel` calls. `wrap()` is unaffected: it always returns the value your factory computed, even if caching that value fails — the write error still surfaces via `"error"` events. In a single-layer setup, any write failure means "every layer failed", so it throws.

A write that succeeds on at least one layer does not throw — and does not guarantee the next read returns the new value. Reads go to layers in order, so if L1 failed the write while L2 accepted it, L1's older entry keeps answering until it expires or is overwritten. Watch `"error"` events for partial write failures.

When a stale answer is worse than an error, use `strictWrites: 'all'`. The call then throws if **any** layer fails, and its error's `errors` lists the reasons. The other layers have still applied the write, so repeat the whole call rather than undoing it:

```ts
const cache = new CacheManager({ layers, strictWrites: 'all' });

async function invalidate(key: string, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await cache.delete(key); // safe to repeat
    } catch (error) {
      if (i === attempts) throw error; // some layer may still hold the old value
    }
  }
}
```

## Miss latency and `wrapWrites`

By default `wrap()` resolves only after the computed value has been written to every layer, so a read issued right after it sees the value — as long as those writes succeeded, the entry has not expired, and no concurrent `set`/`delete` replaced it. The cost is that a slow layer adds its full write latency to every miss — and to every caller coalesced onto that miss. A Redis instance that is degraded rather than down is the case that hurts: it accepts writes, slowly, and each `wrap()` miss waits for them.

Set `wrapWrites: "background"` to resolve as soon as the factory does and let the layer writes settle afterwards:

```ts
const cache = new CacheManager({
  layers: [memory, redis],
  wrapWrites: 'background', // default is "await"
});
```

The trade-off is a brief window where `wrap()` has returned but the value is not cached yet, so a request arriving inside that window recomputes it. Write failures still surface as `"error"` events either way. Keep the default when correctness depends on read-your-write behavior (a `wrap()` immediately followed by a `get()` on the same key); choose `"background"` when miss latency matters more.

On shutdown, call `await cache.close()` before closing the clients: it waits up to 5 seconds (`drainTimeoutMs`) for background writes and backfills to finish.

## Value fidelity across layers

`MemoryAdapter` stores live references by default, while the Redis, SQLite, and Memcache adapters JSON round-trip values. A `Date` survives an L1 hit but comes back as an ISO string when L2 serves the same key. If you cache rich types in a multi-layer setup, either store plain JSON-safe data or set `new MemoryAdapter({ serialization: "json" })` for consistent shapes (this also prevents callers from mutating cached objects in place). In `json` mode, as in the other JSON adapters, a value JSON has no form for (`undefined`, a function, a symbol) is not stored, and one it rejects (a circular reference, a `BigInt`) fails the write on that layer.

Two consequences to keep in mind with the default `"reference"` mode:

- `wrap()` returns the factory's own value on a miss, and a JSON copy of it when a JSON layer answers later. Code that calls `user.createdAt.getTime()` therefore works on the miss and fails on the hit. Have the factory return JSON-safe data so both look the same.
- Callers coalesced onto one `wrap()`, and every L1 hit after it, receive the **same object**. Treat cached values as read-only.

## Memory Management

### TTL-Based Expiration

The `MemoryAdapter` uses TTL-based expiration. Set `defaultTtlMs` on the adapter to automatically expire entries:

```ts
new MemoryAdapter({ defaultTtlMs: 30_000 }); // entries expire after 30 seconds
```

Without `defaultTtlMs`, entries never expire unless a TTL is passed via `set`/`wrap`. For production workloads with unbounded key spaces, always set a `defaultTtlMs` to prevent memory growth:

```ts
// OK: finite set of config keys
const configCache = new MemoryAdapter();

// Better: unbounded user IDs with TTL-based cleanup
const userCache = new MemoryAdapter({ defaultTtlMs: 60_000 });
```

### Memory growth

- `MemoryAdapter`: expired entries are removed when read, and each write removes a few more. To bound memory, set `maxKeys`: once it is reached, a new key evicts the least recently used entry. Set `checkPeriodMs` to also remove expired entries on a timer, which frees memory when writes stop; call `await cache.close()` on shutdown if `checkPeriodMs` is set (`ZigguratModule` does this for you).
- `SQLiteAdapter`: expired rows are removed lazily on access. Call `purgeExpired()` periodically in long-running processes.

## Performance Tips

### Layer Order Matters

Place the fastest layer first. Each layer is queried sequentially — if L1 has the value, L2 is never consulted:

```ts
// Correct: fast → slow
layers: [new MemoryAdapter(), new RedisAdapter({ client: redis })];

// Wrong: slow → fast (Redis is always checked first)
layers: [new RedisAdapter({ client: redis }), new MemoryAdapter()];
```

### Avoid Over-Caching

Not everything benefits from caching. Consider:

- **Cache**: Expensive queries, external API calls, computed aggregations
- **Don't cache**: Fast lookups, writes, data that changes on every request

### TTL Strategy

| Data Type        | Suggested TTL | Rationale                        |
| ---------------- | ------------- | -------------------------------- |
| User profiles    | 5-15 minutes  | Changes infrequently             |
| Product listings | 1-10 minutes  | Moderate change rate             |
| Search results   | 30-60 seconds | Changes often, short-lived value |
| Configuration    | 5-30 minutes  | Rarely changes                   |
| Real-time data   | Don't cache   | Stale data is harmful            |

## Functional Testing

Ziggurat includes functional tests that run against real cache backends. These are separated from the default hermetic test suite and require explicit invocation.

### Running Default (Hermetic) Tests

```bash
# No external services needed
pnpm test
```

All unit, contract, and integration tests pass without Redis or any other backend running.

### Running Functional Tests Against Local Backends

```bash
# Redis
export REDIS_URL=redis://localhost:6379
pnpm test:functional:redis

# Memcached
export MEMCACHE_URL=localhost:11211
pnpm test:functional:memcache

# Redis Cluster (any one node of a cluster with at least two masters)
export REDIS_CLUSTER_URL=redis://localhost:7001
pnpm test:functional:redis-cluster

# SQLite (no external service needed)
pnpm test:functional:sqlite
```

### Using Docker Compose

If you don't have backends installed locally, start them via Docker Compose:

```bash
# Start Redis
docker compose --profile redis up -d

# Start a three-node Redis Cluster
docker compose --profile redis-cluster up -d --wait

# Start Memcached
docker compose --profile memcached up -d

# Configure environment — copy .env.example then run tests
# (vitest functional configs auto-load .env from repo root)
cp .env.example .env

# Run functional tests
pnpm test:functional:redis
pnpm test:functional:redis-cluster
pnpm test:functional:memcache
pnpm test:functional:sqlite

# Stop backends when done
docker compose --profile redis --profile redis-cluster --profile memcached down
```

### Running All Functional Suites

```bash
pnpm test:functional
```

This runs functional tests for all configured backends (Redis, Memcached, SQLite). The Redis Cluster suite is separate.

### CI Workflow

Functional tests run automatically in GitHub Actions via the `functional` jobs in `.github/workflows/ci.yml`. Each backend is provisioned as a service container and tested in a separate matrix job, reporting results independently from the hermetic test suite.

### Adding a New Backend

To add functional tests for a new adapter (e.g., Postgres):

1. Create test files under `packages/<adapter>/tests/functional/`
2. Add `vitest.functional.config.ts` in the adapter package
3. Add `test:functional` script to the adapter's `package.json`
4. Add a profile to `docker-compose.yml`
5. Add the env var (e.g., `POSTGRES_URL`) to `.env.example`
6. Add a matrix entry to the `functional` job in `.github/workflows/ci.yml`
7. Add `test:functional:<adapter>` to the root `package.json`
