# Redis Adapter

The `@ziggurat-cache/redis` package provides a `RedisAdapter` that uses [ioredis](https://github.com/redis/ioredis) to store cached values in Redis. It's designed as a shared L2 (or deeper) layer in a multi-layer cache stack.

## Installation

```bash
npm install @ziggurat-cache/redis ioredis
```

`ioredis` is a peer dependency — you bring your own client and manage the connection lifecycle.

## Basic Setup

```ts
import { CacheManager, MemoryAdapter } from '@ziggurat-cache/core';
import { RedisAdapter } from '@ziggurat-cache/redis';
import Redis from 'ioredis';

const redis = new Redis('redis://localhost:6379');

const cache = new CacheManager({
  layers: [
    new MemoryAdapter({ defaultTtlMs: 30_000 }),
    new RedisAdapter({ client: redis, defaultTtlMs: 600_000 }),
  ],
});
```

## Configuration

### `RedisAdapterOptions`

| Property               | Type               | Default      | Description                                                                                                                                    |
| ---------------------- | ------------------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`               | `Redis \| Cluster` | _(required)_ | A configured ioredis client: standalone, Sentinel, or [Cluster](#cluster).                                                                     |
| `prefix`               | `string`           | `""`         | String prepended to all keys for infrastructure-level isolation.                                                                               |
| `allowUnprefixedClear` | `boolean`          | `false`      | Permits `clear()`/`flushAll()` when no `prefix` is set. Without it, those methods refuse to run rather than delete the whole database.         |
| `defaultTtlMs`         | `number`           | _none_       | Fallback TTL applied when no `ttlMs` is passed to `set`/`wrap`. An explicit `ttlMs` always wins. Use `maxTtlMs` to cap all TTLs for the layer. |
| `maxTtlMs`             | `number`           | _none_       | Upper bound applied to every entry's TTL — explicit TTLs, `defaultTtlMs`, and otherwise-permanent entries are all capped to this.              |

### Key Prefixing

Use the `prefix` option to namespace keys and avoid collisions when sharing a Redis instance:

```ts
const userCache = new RedisAdapter({
  client: redis,
  prefix: 'myapp:users:',
});

const productCache = new RedisAdapter({
  client: redis,
  prefix: 'myapp:products:',
});
```

When you call `userCache.set("42", userData)`, the actual Redis key is `myapp:users:42`.

The `clear()` method only deletes keys matching the adapter's prefix, so different prefixes are fully isolated.

`clear()` and `flushAll()` both delete only keys under the adapter's `prefix`, using incremental `SCAN` (never `FLUSHDB`). Each page of keys is deleted with `UNLINK` as it arrives, so memory stays bounded however many keys match. `mdel()` likewise splits large key lists into `UNLINK` commands of at most 500 keys, so no single command holds Redis's main thread for long.

With an empty prefix there is nothing to scope to, so both methods **throw instead of running** — deleting every key in a possibly shared database is not something to do by accident:

```ts
const adapter = new RedisAdapter({ client: redis }); // no prefix
await adapter.clear(); // throws

// Wiping the whole database is a deliberate choice:
const wipe = new RedisAdapter({ client: redis, allowUnprefixedClear: true });
await wipe.clear(); // scans and deletes everything
```

Reads, writes, and single-key deletes are unaffected by this — only the two bulk operations are guarded.

#### ioredis `keyPrefix`

The adapter's `prefix` composes with the ioredis client's own `keyPrefix` option: a client created with `new Redis({ keyPrefix: "app:" })` and an adapter with `prefix: "users:"` store `get("42")` at `app:users:42`. ioredis applies `keyPrefix` to key arguments but not to `SCAN` patterns, so the adapter adds it to the pattern itself; `clear()`, `flushAll()` and `keys()` see exactly the keys the adapter wrote. A client `keyPrefix` also counts as scoping for the guard above, so an adapter without its own `prefix` clears only the keys behind the client's `keyPrefix`.

## How Data is Stored

Values are stored as JSON strings in Redis. Each entry is a serialized `CacheEntry`:

```json
{
  "value": { "id": 42, "name": "Alice" },
  "expiresAt": 1711382400000
}
```

### TTL Handling

- **With TTL**: The adapter uses Redis `PSETEX` (set with millisecond precision expiry). Redis handles expiration natively, and the `expiresAt` timestamp is stored in the JSON for backfill TTL calculations.
- **Without TTL**: The adapter uses `SET` with no expiry. The `expiresAt` field is `null`.

Both Redis-native TTL and the `expiresAt` check in `get` are enforced. Redis owns the real expiry; the `expiresAt` check is a backstop for clock drift, and an entry that fails it is reported as a miss **without being deleted**. A reader whose clock runs fast must not evict entries that other nodes still consider valid.

## Sharing a Redis Client

You can share a single ioredis client across multiple `RedisAdapter` instances. Use different prefixes to isolate key spaces:

```ts
const redis = new Redis();

const cache = new CacheManager({
  layers: [new MemoryAdapter(), new RedisAdapter({ client: redis, prefix: 'cache:' })],
});

const sessionStore = new RedisAdapter({
  client: redis,
  prefix: 'sessions:',
});
```

## Connection Management

The `RedisAdapter` does not manage the Redis connection. You are responsible for creating and closing the client:

```ts
const redis = new Redis('redis://localhost:6379');

// ... use the cache ...

// When shutting down:
await redis.quit();
```

For applications with graceful shutdown:

```ts
process.on('SIGTERM', async () => {
  await redis.quit();
  process.exit(0);
});
```

## Redis Cluster and Sentinel

Since you provide your own ioredis client, you can use any ioredis-supported topology.

### Cluster

```ts
import { Cluster } from 'ioredis';

const cluster = new Cluster([
  { host: 'node1', port: 6379 },
  { host: 'node2', port: 6379 },
]);

const adapter = new RedisAdapter({ client: cluster, prefix: 'app:' });
```

A cluster rejects pipelines and multi-key commands whose keys live on different nodes, so the adapter behaves differently there:

- `mget`, `mset` and `mdel` send one command per key, at most 32 at a time, instead of one pipeline. A large batch costs more round trips than on a single Redis.
- `keys()`, `clear()` and `flushAll()` scan every master in turn.
- `clear()` is not atomic across nodes: if one node fails, the keys on others may already be gone.

### Sentinel

```ts
const redis = new Redis({
  sentinels: [
    { host: 'sentinel1', port: 26379 },
    { host: 'sentinel2', port: 26379 },
  ],
  name: 'mymaster',
});

const adapter = new RedisAdapter({ client: redis, prefix: 'app:' });
```

## Serialization

The adapter uses `JSON.stringify` / `JSON.parse` for serialization. This means:

**Supported types**: strings, numbers, booleans, `null`, plain objects, and arrays (including nested).

**Not supported**: `Date` objects (serialized as ISO strings), `Map`, `Set`, `BigInt`, functions, `undefined`, circular references, class instances with methods. A value JSON has no form for, such as a function, is not written, like `undefined`; a `BigInt` or circular reference makes the write fail.

If you need to cache non-JSON-serializable values, serialize them before passing to the cache:

```ts
await cache.set('dates', {
  createdAt: date.toISOString(),
  updatedAt: date.toISOString(),
});
```

`get()` and `mget()` treat an unparseable or malformed (corrupt or legacy) cached payload as a miss, so a single bad entry can't fail a read or a whole batch. A payload counts as malformed unless it is a JSON object with a `value` property and an `expiresAt` that is `null` or a finite number — so a value that serializes to nothing, such as a function or an object whose `toJSON()` returns `undefined`, reads back as a miss rather than a hit carrying `undefined`. Reads never delete: a read-then-delete would race a concurrent writer refreshing the key, and with an empty `prefix` it could reach keys the adapter does not own. The bad payload is replaced by the next `set()` for that key — which `wrap()` does automatically on the miss it just reported.

Any `"__proto__"` key in a stored value, at any depth, is dropped on read, so a payload written into the shared store by something else cannot smuggle a prototype-pollution gadget into code that merges the value. Treat other fields as untrusted input if anything besides your application can write to the store.

## Production Tips

### Use a Prefix

Always set a `prefix` in production. This prevents key collisions with other applications or cache instances sharing the same Redis, and it is what makes `clear()` safe to call at all — without one, `clear()` and `flushAll()` refuse to run.

### Handle Redis Failures Gracefully

Ziggurat's CacheManager automatically skips failing layers. If Redis is down, your memory layer (L1) still serves requests. When Redis comes back, new misses naturally repopulate it.

### Set a Command Timeout

`CacheManager` skips a layer whose operation **fails**, but it waits on one that **hangs** — it has no deadline of its own. ioredis applies no per-command timeout by default, so a stalled Redis can hold every read that falls through to it and every `wrap()` that awaits its write. Set `commandTimeout` so a stall becomes an error the manager can skip:

```ts
const client = new Redis({
  host: 'localhost',
  commandTimeout: 250, // ms; a command with no reply by then rejects
});
```

While the client is disconnected, ioredis also queues commands until it reconnects, bounded by `maxRetriesPerRequest` (default 20 reconnection attempts). Set `enableOfflineQueue: false` if you would rather have commands fail immediately while Redis is unreachable.

### Monitor Key Count

The `clear()` method walks the keyspace with incremental `SCAN`, which does not block the server but does cost a full pass. On instances with millions of keys, prefer TTL-based expiration over calling `clear()`.
