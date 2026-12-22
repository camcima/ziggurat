# Memcache Adapter

The `@ziggurat-cache/memcache` package provides a `MemcacheAdapter` that uses [memjs](https://github.com/memcachier/memjs) to store cached values in Memcached. It's designed as a shared cache layer in a multi-layer cache stack.

## Installation

```bash
npm install @ziggurat-cache/memcache memjs
```

`memjs` is a peer dependency — you bring your own client and manage the connection lifecycle.

## Basic Setup

```ts
import { CacheManager, MemoryAdapter } from '@ziggurat-cache/core';
import { MemcacheAdapter } from '@ziggurat-cache/memcache';
import memjs from 'memjs';

const client = memjs.Client.create('localhost:11211');

const cache = new CacheManager({
  layers: [
    new MemoryAdapter({ defaultTtlMs: 30_000 }),
    new MemcacheAdapter({ client, defaultTtlMs: 600_000 }),
  ],
});
```

## Configuration

| Property           | Type           | Default      | Description                                                                                                                                    |
| ------------------ | -------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`           | `memjs.Client` | _(required)_ | A configured memjs client instance.                                                                                                            |
| `prefix`           | `string`       | `""`         | Key prefix for infrastructure-level isolation.                                                                                                 |
| `defaultTtlMs`     | `number`       | _none_       | Fallback TTL applied when no `ttlMs` is passed to `set`/`wrap`. An explicit `ttlMs` always wins. Use `maxTtlMs` to cap all TTLs for the layer. |
| `maxTtlMs`         | `number`       | _none_       | Upper bound applied to every entry's TTL — explicit TTLs, `defaultTtlMs`, and otherwise-permanent entries are all capped to this.              |
| `allowGlobalFlush` | `boolean`      | `false`      | Permits `clear()`/`flushAll()`, which erase the whole server. Without it they throw.                                                           |

> **Warning:** memcached has no way to enumerate or delete keys by prefix, so `clear()` and `flushAll()` can only `flush` — wiping **the entire memcached server**, including keys written by other applications and other `MemcacheAdapter` prefixes. Both throw unless the adapter was created with `allowGlobalFlush: true`. Do not set it in shared environments.

### Client Timeouts

`CacheManager` skips a layer whose operation fails but waits on one that hangs, so the client's own timeouts are what bound a stalled memcached. memjs sets them by default — `timeout` of 0.5 s per operation, `conntimeout` of twice that, and 2 `retries` — and you can tune them (in **seconds**) when creating the client:

```ts
const client = memjs.Client.create('localhost:11211', {
  timeout: 0.25,
  conntimeout: 0.5,
  retries: 1,
});
```

## TTL Handling

Memcached uses TTLs in **seconds**. The adapter automatically converts from milliseconds, rounding up with `Math.ceil`. A TTL of 0 (or omitted) means no expiration until evicted by memory pressure.

**Client-level `expires` default.** memjs lets you set a default with `memjs.Client.create(url, { expires: 300 })`, and applies it to any write that passes no TTL, because it treats an explicit `expires: 0` as "use the default". So on such a client an entry without a TTL is not permanent: it expires after the client default. The adapter records that in the stored `expiresAt`, so `getTtl()` and backfill into shallower layers match what memcached will actually do. To control TTLs per layer, prefer the adapter's `defaultTtlMs`/`maxTtlMs` over a client default.

Maximum Memcached TTL is 30 days (2,592,000 seconds). Values larger than this are treated as Unix timestamps by the Memcached server.

TTLs longer than 30 days are automatically sent to memcached as an absolute expiry timestamp (memcached interprets large relative values as timestamps), so long TTLs behave correctly.

## Serialization

Values are JSON-serialized as `{ value, expiresAt }` strings and stored as Buffers. On retrieval, the Buffer is converted back to a string and parsed.

Any `"__proto__"` key in a stored value, at any depth, is dropped on read, so a payload written into the shared store by something else cannot smuggle a prototype-pollution gadget into code that merges the value. Treat other fields as untrusted input if anything besides your application can write to the store.

A payload that fails to parse is reported as a miss. Reads never delete — a read-then-delete would race a concurrent writer, and with an empty `prefix` it could reach keys this adapter does not own. The same applies to the embedded `expiresAt` check: memcached owns the real expiry, so the check is only a clock-skew backstop and a reader with a fast clock will not evict entries other nodes still see. The next `set()` for the key replaces the bad payload.

## Limitations

### No Key Enumeration

The Memcached protocol does **not support key enumeration**. Calling `keys()` on this adapter will throw an error:

```
Error: memcache does not support key enumeration. Override keys() to enable.
```

`CacheManager` does not expose a `keys()` of its own — key enumeration is an adapter-level operation reached through `getLayers()`, and calling it on this adapter throws. If you need key enumeration, use Redis or SQLite as the backing store for that layer.

### No Namespace-Scoped Clear

Memcached has no concept of namespaces at the protocol level. Both `clear()` and `flushAll()` call `client.flush()`, which erases **all data** in the Memcached instance, so they throw unless you pass `allowGlobalFlush: true`. To drop one group of entries, delete the keys you know with `mdel()`, or put a version in the `prefix` and change it.

### Key Length

Memcached rejects keys longer than **250 bytes**. The limit applies to the full stored key (the adapter `prefix` plus the key, and the `CacheManager` namespace if any), measured in UTF-8 bytes. Operations on a longer key reject with a `RangeError` before any request is sent; inside a `CacheManager` that surfaces as a layer failure on the `error` event. Hash long or caller-controlled key fragments before using them in a key, for example `user:${createHash("sha256").update(email).digest("hex")}`. A `prefix` of 250 bytes or more is rejected at construction.

## Batch Operations

Memcached does not have native multi-key operations. The adapter uses the `BaseCacheAdapter` defaults, which execute individual `get`/`set`/`delete` calls, at most 32 at a time.
