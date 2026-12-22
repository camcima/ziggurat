# API Reference

## `@ziggurat-cache/core`

### `CacheManager`

The main orchestrator that manages an ordered stack of cache adapters.

```ts
import { CacheManager } from '@ziggurat-cache/core';
```

#### Constructor

```ts
new CacheManager(options: CacheManagerOptions)
```

**`CacheManagerOptions`**:

| Property       | Type                               | Default              | Description                                                                                                                                                          |
| -------------- | ---------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `layers`       | `CacheAdapter[]`                   | _(required)_         | Ordered array of cache layers. L1 is index 0 (fastest). Must contain at least one adapter — the constructor throws on an empty array.                                |
| `namespace`    | `string`                           | _none_               | Prefix prepended to all keys as `namespace:key`. Useful for logical grouping.                                                                                        |
| `syncBackfill` | `boolean`                          | `false`              | When `true`, waits for backfill to complete before returning.                                                                                                        |
| `wrapWrites`   | `"await" \| "background"`          | `"await"`            | Whether `wrap()` waits for the computed value to reach every layer before resolving. `"background"` trades read-your-write for lower miss latency.                   |
| `strictWrites` | `boolean \| "all"`                 | `false`              | When `true`, `set`/`mset`/`delete`/`mdel` throw an `AggregateError` if **every** layer fails the write; when `"all"`, if **any** layer does. `wrap()` is unaffected. |
| `stampede`     | `StampedeConfig`                   | `{ coalesce: true }` | Stampede protection configuration.                                                                                                                                   |
| `events`       | `TypedEventEmitter<CacheEventMap>` | _(auto-created)_     | Optional shared event emitter for observability. If omitted, an internal one is created.                                                                             |

**`StampedeConfig`**:

| Property       | Type      | Default    | Description                                                                                                    |
| -------------- | --------- | ---------- | -------------------------------------------------------------------------------------------------------------- |
| `coalesce`     | `boolean` | `true`     | Combine concurrent cache misses into a single factory call.                                                    |
| `maxJoinAgeMs` | `number`  | _no limit_ | Stop joining an operation that has been running this long; the next caller starts a new one. Must be positive. |

#### Methods

##### `get<T>(key: string): Promise<CacheEntry<T> | null>`

Queries layers sequentially from L1 to L*n*. Returns the first hit and backfills higher layers. Returns `null` on a complete miss.

Each backfilled layer applies its own `defaultTtlMs`, capped by the source entry's recorded remaining lifetime (and by the source layer's `maxTtlMs`, when set), so a layer keeps its own staleness budget and a copy does not outlive its source. See [Backfill](core-concepts.md#backfill).

```ts
const entry = await cache.get<User>('user:42');
if (entry) {
  console.log(entry.value); // User
  console.log(entry.expiresAt); // number | null
}
```

##### `set<T>(key: string, value: T, ttlMs?: number): Promise<void>`

Writes the value to **all** layers. TTL is in milliseconds. Omit to fall back to each layer's `defaultTtlMs`, or to no expiration when a layer has none.

A `ttlMs` of `0` or less means the value is already expired: nothing is stored, and any existing value for the key is removed, as with `delete`. This keeps `set(key, value, deadline - Date.now())` from leaving the previous value readable once the deadline has passed.

```ts
await cache.set('user:42', userData, 300_000);
```

A value of `undefined` is never stored — the write is a no-op on every layer and leaves any existing value under that key untouched.

##### `delete(key: string): Promise<void>`

Removes the key from **all** layers.

```ts
await cache.delete('user:42');
```

##### `getLayers(): readonly CacheAdapter[]`

Returns the configured adapter layers in order (L1 at index 0). Each call returns a new array — mutations to the returned array do not affect the manager's internal state. The adapter references are the same objects passed to the constructor.

Use this to perform adapter-level operations like `clear()`, `flushAll()`, or `keys()` on individual layers:

```ts
const [l1, l2] = cache.getLayers();

// Clear a specific layer
await l1.clear();

// Clear all layers explicitly
for (const layer of cache.getLayers()) {
  await layer.clear();
}

// Get keys from a specific layer
const keys = await l2.keys();

// Flush a specific layer
await l2.flushAll();
```

> **Note**: Adapters returned by `getLayers()` do **not** apply the manager's namespace — they expose their raw API.

##### `close(options?: { drainTimeoutMs?: number }): Promise<void>`

Waits for backfills and background `wrap()` writes still in progress, for at most `drainTimeoutMs` (default 5000), then releases what the cache layers started, by calling `dispose()` on every layer whose adapter implements it, such as `MemoryAdapter`'s `checkPeriodMs` timer. Call it when your process or test shuts down; `ZigguratModule` calls it for you on application shutdown.

Every layer is attempted, even if one fails; any failures are then reported together as an `AggregateError`. Clients you passed to an adapter (an ioredis, memjs or better-sqlite3 instance) are **not** closed: you created them, so you close them, after `close()` resolves.

##### `wrap<T>(key: string, factory: () => Promise<T>, ttlMs?: number): Promise<T>`

The primary API. Checks the cache first. On a miss, calls the factory, caches the result across all layers, and returns it. Includes stampede protection via request coalescing.

```ts
const user = await cache.wrap('user:42', async () => db.users.findById(42), 300_000);
```

**Behavior**:

1. If coalescing is enabled and a `wrap()` for the same key is already in progress, attach to it (emitting `wrap:coalesce`) and return its result, unless it is older than `stampede.maxJoinAgeMs` or is itself waiting for this call (see [Nested `wrap()` calls](core-concepts.md#nested-wrap-calls)).
2. Otherwise, check all layers sequentially (like `get`).
3. If found, return `entry.value`.
4. If not found, call the factory, store the result in every layer, and return the value.
5. If the factory throws, the error propagates to all coalesced callers and the in-flight entry is cleaned up.
6. If the key is `set`, `delete`d, `mset`, or `mdel`ed while steps 2–4 are in progress, the computed value is still returned but not stored, and later callers start a new operation.

A `ttlMs` that is `NaN` or infinite throws a `TypeError` before anything runs, as it does in `set` and `mset`.

Step 4 waits for every layer to accept the write before resolving. Set `wrapWrites: "background"` on the manager to resolve as soon as the factory does; the writes then settle in the background and failures surface only as `"error"` events.

##### `del(key: string): Promise<void>`

Alias for `delete`. Convenience method for developers coming from Redis-style APIs.

##### `mget<T>(keys: readonly string[]): Promise<Map<string, CacheEntry<T>>>`

Batch get across layers with backfill. Missing keys are absent from the returned Map. Layers are queried sequentially with a shrinking remaining set — keys found in L1 are not queried in L2.

```ts
const entries = await cache.mget<number>(['a', 'b', 'missing']);
entries.get('a')?.value; // number
entries.has('missing'); // false
```

##### `mset<T>(entries: readonly CacheSetEntry<T>[]): Promise<void>`

Batch set across all layers with optional per-entry TTL. Writes to all layers in parallel.

```ts
await cache.mset([
  { key: 'a', value: 1, ttlMs: 60_000 },
  { key: 'b', value: 2 },
]);
```

##### `mdel(keys: readonly string[]): Promise<void>`

Batch delete across all layers.

```ts
await cache.mdel(['a', 'b']);
```

##### `getTtl(key: string): Promise<TtlResult>`

Returns TTL information from the first layer with a hit. Returns a discriminated union:

```ts
const result = await cache.getTtl('key');
switch (result.kind) {
  case 'missing':
    break; // key not found
  case 'permanent':
    break; // key exists, no expiration
  case 'expiring': // key exists, expires in result.ttlMs ms
    console.log(result.ttlMs);
    break;
}
```

##### `has(key: string): Promise<boolean>`

Check existence across layers. Returns `true` on first hit.

##### `on<K extends keyof CacheEventMap>(event: K, listener: (e: CacheEventMap[K]) => unknown): () => void`

Subscribe to cache events for observability. Returns an unsubscribe function. Events are emitted synchronously and have zero cost when no listeners are attached.

Listeners are fire-and-forget: a return value is ignored, an `async` listener is not awaited, and neither a thrown error nor a rejected promise reaches the cache operation (or becomes an unhandled rejection). Each `on()` call is its own registration, so subscribing the same function twice delivers each event to it twice, and each returned unsubscribe function removes only its own registration (calling it again is a no-op). A listener added while an event is being dispatched first receives the next event, not the current one.

```ts
// Track hit/miss ratio
const unsub = cache.on('hit', (e) => {
  console.log(`Hit on ${e.key} from layer ${e.layerName} in ${e.durationMs}ms`);
});

// Later: stop listening
unsub();
```

**Available events:**

| Event           | Key Fields                                                       | Emitted When                                                                                                                                                                     |
| --------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hit`           | `key`, `layerName`, `layerIndex`, `durationMs`                   | `get()` finds a value in any layer                                                                                                                                               |
| `miss`          | `key`, `durationMs`                                              | `get()` exhausts all layers                                                                                                                                                      |
| `set`           | `key`, `ttlMs`, `durationMs`                                     | `set()` (or a `wrap()` store) finishes and at least one layer accepted the write; a write every layer rejected emits only `error` events                                         |
| `delete`        | `key`, `durationMs`                                              | `delete()` finishes and at least one layer accepted the delete                                                                                                                   |
| `error`         | `key`, `keys?`, `operation`, `layerName`, `layerIndex`, `error`  | Any layer throws during an operation. For a batch, `keys` holds every key and `key` is a readable label naming at most 10 of them                                                |
| `backfill`      | `key`, `sourceLayerName`, `sourceLayerIndex`, `targetLayerNames` | A backfill **finished** after a lower-layer hit. `targetLayerNames` lists only the layers that accepted the copy; failures arrive as `error` events with `operation: "backfill"` |
| `wrap:hit`      | `key`, `durationMs`                                              | `wrap()` finds a cached value                                                                                                                                                    |
| `wrap:miss`     | `key`, `durationMs`, `factoryDurationMs`                         | `wrap()` called the factory. Emitted when the call completes: `durationMs` covers lookup, factory, and awaited writes; `factoryDurationMs` the factory alone.                    |
| `wrap:coalesce` | `key`                                                            | `wrap()` joins an in-flight request                                                                                                                                              |
| `mget`          | `keys`, `hitCount`, `missCount`, `durationMs`                    | `mget()` completes                                                                                                                                                               |
| `mset`          | `keyCount`, `durationMs`                                         | `mset()` completes and at least one layer accepted the batch                                                                                                                     |
| `mdel`          | `keyCount`, `durationMs`                                         | `mdel()` completes and at least one layer accepted the batch                                                                                                                     |

All events include an optional `namespace` field when the manager has a namespace configured. `mget` reports its `keys`, `hitCount`, and `missCount` over the deduplicated key set, so repeating a key in one call does not inflate the counts.

See [Observability](#zigguratolel) for OpenTelemetry integration.

---

### `CacheSetEntry<T>`

Input type for `mset` with optional per-entry TTL.

```ts
interface CacheSetEntry<T> {
  key: string;
  value: T;
  ttlMs?: number;
}
```

### `TtlResult`

Discriminated union returned by `getTtl`.

```ts
type TtlResult = { kind: 'missing' } | { kind: 'permanent' } | { kind: 'expiring'; ttlMs: number };
```

### `BaseCacheAdapter`

Abstract class that implements `CacheAdapter` with default implementations for all extended methods. New adapters should extend this class and only implement the 4 core methods: `get`, `set`, `delete`, `clear`.

Extending it also supplies `ttlPolicy` from the TTL options you pass to `super()`, which is how `CacheManager` keeps backfilled entries inside your layer's policy. The default `mget` returns a **partial result** — a key whose `get` throws is omitted rather than rejecting the batch — unless **every** key's `get` throws, in which case it rejects with an `AggregateError` so an outage is reported as a layer failure rather than read as a batch of misses. `mset`/`mdel` reject on any failure so a failed write is reported as a layer failure. `dispose()` is a no-op; override it if your adapter starts timers or owns connections.

```ts
import { BaseCacheAdapter } from '@ziggurat-cache/core';
```

See [Custom Adapters](custom-adapters.md) for a guide on building your own.

---

### `MemoryAdapter`

In-process cache adapter backed by a `Map`, with least-recently-used eviction when `maxKeys` is set.

```ts
import { MemoryAdapter } from '@ziggurat-cache/core';
```

#### Constructor

```ts
new MemoryAdapter(options?: MemoryAdapterOptions)
```

**`MemoryAdapterOptions`**:

| Property        | Type                    | Default           | Description                                                                                                                                                      |
| --------------- | ----------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultTtlMs`  | `number`                | _none_            | Fallback TTL applied when no `ttlMs` is passed to `set`/`wrap`. An explicit `ttlMs` always wins. Use `maxTtlMs` to cap all TTLs for the layer. Must be positive. |
| `maxTtlMs`      | `number`                | _none_            | Upper bound applied to every entry's TTL — explicit TTLs, `defaultTtlMs`, and otherwise-permanent entries are all capped to this. Must be positive.              |
| `checkPeriodMs` | `number`                | _none_ (disabled) | Interval for removing all expired entries. Without it they are removed when read, and a few at a time by later writes. Prefer >= 1000.                           |
| `maxKeys`       | `number`                | _unlimited_       | Maximum number of entries. When it is reached, a new key evicts expired entries first, then the least recently used one.                                         |
| `serialization` | `"reference" \| "json"` | `"reference"`     | `"reference"` stores live object references (fastest); `"json"` JSON round-trips for cross-layer fidelity and mutation safety.                                   |

```ts
// Unbounded, no default TTL
const memory = new MemoryAdapter();

// 30-second default TTL
const memory = new MemoryAdapter({ defaultTtlMs: 30_000 });
```

#### Properties

| Property | Type     | Value      |
| -------- | -------- | ---------- |
| `name`   | `string` | `"memory"` |

#### Methods

Implements the full `CacheAdapter` interface including `has`, `getTtl`, `keys`, `mget`, `mset`, `mdel`, `flushAll`.

- Expired entries (past their TTL) are removed when read, and each write checks and removes a few more.
- `size` — Number of entries held, including expired ones not yet removed.
- `dispose()` — Stops the periodic eviction timer. `CacheManager.close()` calls it, so you rarely need to call it directly.
- `close()` — Same as `dispose()`, but synchronous.

---

### `CacheEntry<T>`

The standard return type from adapter `get` methods.

```ts
interface CacheEntry<T> {
  value: T;
  expiresAt: number | null; // Unix timestamp in ms, or null for no expiration
}
```

---

### `CacheAdapter`

The contract every storage backend must implement.

```ts
interface CacheAdapter {
  readonly name: string;
  /** Optional; lets CacheManager keep backfilled copies within this layer's policy. */
  readonly ttlPolicy?: { defaultTtlMs?: number; maxTtlMs?: number };
  get<T>(key: string): Promise<CacheEntry<T> | null>;
  set<T>(key: string, value: T, ttlMs?: number): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  has(key: string): Promise<boolean>;
  getTtl(key: string): Promise<TtlResult>;
  keys(): Promise<string[]>;
  mget<T>(keys: readonly string[]): Promise<Map<string, CacheEntry<T>>>;
  mset<T>(entries: readonly CacheSetEntry<T>[]): Promise<void>;
  mdel(keys: readonly string[]): Promise<void>;
  flushAll(): Promise<void>;
  dispose?(): Promise<void>; // optional; called by CacheManager.close()
}
```

See [Custom Adapters](custom-adapters.md) for a guide on building your own. Extend `BaseCacheAdapter` for default implementations of all extended methods.

---

## `@ziggurat-cache/redis`

### `RedisAdapter`

Cache adapter for Redis using `ioredis`. Stores values as JSON strings.

```ts
import { RedisAdapter } from '@ziggurat-cache/redis';
```

#### Constructor

```ts
new RedisAdapter(options: RedisAdapterOptions)
```

**`RedisAdapterOptions`**:

| Property               | Type                         | Default      | Description                                                                                                                                                      |
| ---------------------- | ---------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`               | `Redis \| Cluster` (ioredis) | _(required)_ | A configured ioredis client: standalone, Sentinel, or Cluster.                                                                                                   |
| `prefix`               | `string`                     | `""`         | Key prefix for infrastructure-level isolation. All keys are stored as `prefix + key`.                                                                            |
| `allowUnprefixedClear` | `boolean`                    | `false`      | Permits `clear()`/`flushAll()` with no `prefix` configured. Without it they throw rather than deleting every key in the database.                                |
| `defaultTtlMs`         | `number`                     | _none_       | Fallback TTL applied when no `ttlMs` is passed to `set`/`wrap`. An explicit `ttlMs` always wins. Use `maxTtlMs` to cap all TTLs for the layer. Must be positive. |
| `maxTtlMs`             | `number`                     | _none_       | Upper bound applied to every entry's TTL — explicit TTLs, `defaultTtlMs`, and otherwise-permanent entries are all capped to this. Must be positive.              |

```ts
import Redis from 'ioredis';

const adapter = new RedisAdapter({
  client: new Redis('redis://localhost:6379'),
  prefix: 'myapp:',
  defaultTtlMs: 600_000, // 10-minute default TTL
});
```

#### Properties

| Property | Type     | Value     |
| -------- | -------- | --------- |
| `name`   | `string` | `"redis"` |

#### Methods

Implements the full `CacheAdapter` interface.

- **`get`**: Fetches the key from Redis, parses the JSON, and checks expiration. Returns `null` for missing, expired, or unparseable keys — reads never delete.
- **`set`**: Serializes the value as `{ value, expiresAt }` JSON. Uses `PSETEX` for entries with TTL, `SET` for entries without. An `undefined` value is skipped.
- **`delete`**: Deletes the prefixed key.
- **`clear`**: Scans for all keys matching the prefix pattern and deletes them a page at a time. On a Redis Cluster every master is scanned. Failed deletes throw `AggregateError`. Throws when no `prefix` is configured unless `allowUnprefixedClear` is set.
- **`mget`**: Uses a pipeline for batch reads. Per-key read errors are skipped and the successful entries are returned — this means `mget()` may return a partial result map rather than rejecting the entire batch. If every command in the pipeline fails, `mget()` rejects with an `AggregateError`.
- **`mset`**: Uses a pipeline for batch writes. Entries with `ttlMs <= 0` are not stored, and any existing value for those keys is deleted in the same pipeline. Pipeline command failures throw `AggregateError`.

On a Redis Cluster, `mget`, `mset` and `mdel` send one command per key instead of a pipeline, at most 32 at a time.

See [Redis Adapter](redis-adapter.md) for detailed usage.

---

## `@ziggurat-cache/nestjs`

### `ZigguratModule`

NestJS dynamic module that provides a `CacheManager` via dependency injection.

```ts
import { ZigguratModule } from '@ziggurat-cache/nestjs';
```

#### `ZigguratModule.forRoot(options: CacheManagerOptions): DynamicModule`

Synchronous registration: the options are known up front. The `CacheManager` is created when Nest compiles the module, so invalid options throw then.

```ts
@Module({
  imports: [
    ZigguratModule.forRoot({
      layers: [new MemoryAdapter()],
    }),
  ],
})
export class AppModule {}
```

The module is registered **globally** — the `CacheManager` is available for injection in any module without re-importing.

#### `ZigguratModule.forRootAsync(options: ZigguratModuleAsyncOptions): DynamicModule`

Asynchronous registration. Use when your cache configuration depends on other providers (e.g., `ConfigService`).

**`ZigguratModuleAsyncOptions`**:

| Property     | Type                                                               | Description                                |
| ------------ | ------------------------------------------------------------------ | ------------------------------------------ |
| `imports`    | `any[]`                                                            | Modules to import (e.g., `ConfigModule`).  |
| `useFactory` | `(...args) => CacheManagerOptions \| Promise<CacheManagerOptions>` | Factory function that returns the options. |
| `inject`     | `any[]`                                                            | Providers to inject into the factory.      |

```ts
@Module({
  imports: [
    ZigguratModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        layers: [
          new MemoryAdapter({ defaultTtlMs: config.get('CACHE_DEFAULT_TTL') }),
          new RedisAdapter({ client: new Redis(config.get('REDIS_URL')) }),
        ],
      }),
    }),
  ],
})
export class AppModule {}
```

---

### `@Cached()` Decorator

Method decorator that transparently wraps a service method with `CacheManager.wrap()`.

```ts
import { Cached } from '@ziggurat-cache/nestjs';
```

#### Signature

```ts
@Cached(options: CachedDecoratorOptions)
```

**`CachedDecoratorOptions`**:

| Property | Type                         | Description                                                              |
| -------- | ---------------------------- | ------------------------------------------------------------------------ |
| `key`    | `(...args: any[]) => string` | Function that receives the method's arguments and returns the cache key. |
| `ttlMs`  | `number`                     | _(optional)_ TTL in milliseconds.                                        |

```ts
@Injectable()
export class ProductService {
  @Cached({
    key: (id: string) => `product:${id}`,
    ttlMs: 600_000,
  })
  async getProduct(id: string) {
    return this.db.products.findById(id);
  }
}
```

A `ttlMs` that is `NaN` or infinite throws when the class is defined.

The decorator injects the `CacheManager` automatically. Stampede protection (request coalescing) is included — concurrent calls for the same key share a single method invocation.

---

### `CACHE_MANAGER`

Injection token for the `CacheManager` instance. Use this for manual injection:

```ts
import { Inject } from '@nestjs/common';
import { CACHE_MANAGER } from '@ziggurat-cache/nestjs';
import type { CacheManager } from '@ziggurat-cache/core';

@Injectable()
export class MyService {
  constructor(@Inject(CACHE_MANAGER) private cache: CacheManager) {}

  async doSomething() {
    return this.cache.wrap('key', () => this.expensiveWork());
  }
}
```

---

<a id="zigguratolel"></a>

## `@ziggurat-cache/otel`

### `instrumentCacheManager`

Connects a `CacheManager`'s event system to OpenTelemetry metrics. Requires `@opentelemetry/api` as a peer dependency — bring your own OTel SDK and exporter.

```ts
import { instrumentCacheManager } from '@ziggurat-cache/otel';
```

#### Signature

```ts
instrumentCacheManager(cacheManager: CacheManager, options?: InstrumentationOptions): () => void
```

**`InstrumentationOptions`**:

| Property    | Type     | Default      | Description                          |
| ----------- | -------- | ------------ | ------------------------------------ |
| `meterName` | `string` | `"ziggurat"` | Name passed to `metrics.getMeter()`. |

Returns a cleanup function that unsubscribes all listeners.

Every metric carries a `cache.namespace` attribute when the instrumented manager has a namespace, so several managers sharing one meter stay distinguishable. Managers without a namespace record no such attribute.

#### Recorded Metrics

**Counters:** (`cache.namespace` is added to every row below when the manager has one)

| Metric Name                    | Attributes                                            | Description                              |
| ------------------------------ | ----------------------------------------------------- | ---------------------------------------- |
| `ziggurat.cache.hit`           | `cache.layer`, `cache.layer_index`, `cache.operation` | Cache hits                               |
| `ziggurat.cache.miss`          | `cache.operation`                                     | Cache misses                             |
| `ziggurat.cache.set`           |                                                       | Set operations                           |
| `ziggurat.cache.delete`        |                                                       | Delete operations                        |
| `ziggurat.cache.mget`          |                                                       | Number of cache mget operations          |
| `ziggurat.cache.mset`          |                                                       | Number of cache mset operations          |
| `ziggurat.cache.mdel`          |                                                       | Number of cache mdel operations          |
| `ziggurat.cache.error`         | `cache.layer`, `cache.layer_index`, `cache.operation` | Layer errors                             |
| `ziggurat.cache.backfill`      | `cache.source_layer`, `cache.source_layer_index`      | Completed backfills                      |
| `ziggurat.cache.wrap.hit`      |                                                       | Wrap cache hits                          |
| `ziggurat.cache.wrap.miss`     |                                                       | Wrap cache misses (factory called)       |
| `ziggurat.cache.wrap.coalesce` |                                                       | Coalesced requests (stampede prevention) |

**Histograms:**

| Metric Name                            | Attributes                       | Unit | Description                    |
| -------------------------------------- | -------------------------------- | ---- | ------------------------------ |
| `ziggurat.cache.duration`              | `cache.operation`, `cache.layer` | ms   | Duration of cache operations   |
| `ziggurat.cache.wrap.factory_duration` |                                  | ms   | Duration of wrap factory calls |

#### Usage

```ts
import { CacheManager, MemoryAdapter } from '@ziggurat-cache/core';
import { instrumentCacheManager } from '@ziggurat-cache/otel';

const cache = new CacheManager({
  layers: [new MemoryAdapter()],
});

// Start recording metrics
const cleanup = instrumentCacheManager(cache, { meterName: 'my-app' });

// Use cache normally — metrics are recorded automatically
await cache.wrap('key', () => fetchData());

// On shutdown
cleanup();
```
