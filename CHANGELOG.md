# Changelog

## [0.8.0](https://github.com/camcima/ziggurat/compare/v0.7.0...v0.8.0) (2026-12-22)

### ⚠ BREAKING CHANGES

* **Memcache `clear()` and `flushAll()` throw by default.** Memcached can only erase the whole server, including other applications' keys. Pass `allowGlobalFlush: true` to `MemcacheAdapter` if that is what you want.
* **`MemoryAdapter` `maxKeys` evicts instead of refusing.** When it is reached, a new key now removes expired entries first, then the least recently used one. Before, the write of the new key failed.
* **A `NaN` or infinite `ttlMs` throws a `TypeError`** from `set()`, `mset()` and `wrap()`, and from `@Cached()` when the class is defined. For no expiration, omit it.

### Behavior changes

These changes alter what callers and custom adapters can observe:

* **Reads no longer restore deleted values.** A `get`, `mget` or `wrap` that overlaps a `set` or `delete` of the same key on the same manager still returns what it read, but no longer copies it into the faster layers.
* **`wrap()` calls that would wait on themselves run their factory.** A factory that called `wrap()` for its own key, directly or through other keys or managers, used to hang forever.
* **`backfill` events report finished copies.** They fire after the writes settle, and `targetLayerNames` lists only the layers that accepted the copy. The OTel backfill counter follows.
* **Writing `undefined` emits no event.** Nothing was stored before either, but a `set` event was emitted. `mset` events count only the entries that were written.
* **Batch `error` events shorten `key`.** It names at most 10 keys; the new `keys` array holds all of them.
* **`CacheManager.close()` waits for background work**, for at most 5 seconds, before disposing the layers. Set `drainTimeoutMs` to change the limit.
* **Redis and Memcache skip values JSON cannot represent.** Writing a function or symbol is now a no-op that leaves the existing value in place, as on the other adapters, instead of overwriting it with an entry that reads as a miss.
* **SQLite reads do not wait for other writers.** If the database is locked or read-only, an expired or corrupt row found by a read is left for later instead of blocking or failing the read. `has()`, `getTtl()` and `keys()` now also find values nested more than 1,000 levels deep, as `get()` already did.
* **OTel metrics have new attributes:** `cache.layer_index` on hits and errors, and `cache.source_layer_index` on backfills. They tell apart layers of the same type, which are now separate time series.
* **`node-cache` is no longer a dependency.** `@ziggurat-cache/core` has no runtime dependencies.
* **Adapters accept compatible `core` versions.** The other packages now depend on `@ziggurat-cache/core` as `^0.8.0` instead of one exact version ([#122](https://github.com/camcima/ziggurat/issues/122)).

### Features

* **redis:** support Redis Cluster. Pass an ioredis `Cluster` as `client`, without a cast. Previously batches and `clear()` failed on a cluster ([#129](https://github.com/camcima/ziggurat/issues/129))
* **core:** `strictWrites: 'all'` throws when any layer fails a write, not only when every layer does ([#129](https://github.com/camcima/ziggurat/issues/129))
* **core:** `stampede.maxJoinAgeMs` stops new callers from joining a `wrap()` that has been running too long ([#129](https://github.com/camcima/ziggurat/issues/129))
* **core:** export `encodeCacheEntry()`, the counterpart of `decodeCacheEntry()`, for custom adapters; add `MemoryAdapter.size` ([#129](https://github.com/camcima/ziggurat/issues/129))
* **sqlite:** `configureConnection: false` leaves the connection's journal mode, synchronous and busy timeout settings alone ([#129](https://github.com/camcima/ziggurat/issues/129))

### Bug Fixes

* **core:** a layer that throws synchronously no longer stops the write to the other layers ([#129](https://github.com/camcima/ziggurat/issues/129))
* **docs:** the custom SQLite adapter example opened a temporary database instead of the given file ([#129](https://github.com/camcima/ziggurat/issues/129))

## [0.7.0](https://github.com/camcima/ziggurat/compare/v0.6.0...v0.7.0) (2026-12-04)

### Behavior changes

These changes alter what callers and custom adapters can observe:

* **A write with `ttlMs <= 0` deletes the existing value.** Such a write was already not stored, but it left any previous value under the key readable, while still emitting a `set` event. Every adapter now removes the key, so `set(key, value, deadline - Date.now())` after the deadline no longer serves the value it was meant to replace (#118).
* **`defaultTtlMs: 0` and `maxTtlMs: 0` throw at construction.** Either value made every write it applied to a silent no-op that still reported success. The error now says "finite, positive" instead of "finite, non-negative" (#115).
* **Prototype-named and empty keys work in `MemoryAdapter`.** Keys such as `"toString"`, `"constructor"` and `"__proto__"` were resolved through `Object.prototype`, which produced phantom hits, let `__proto__` writes leak into other keys, and could disable `maxKeys`. The empty key now reports its TTL correctly (#113).
* **`@Cached()` rejects unsupported targets.** Applying it to a static method or an accessor throws when the class is defined. A detached call (`const fn = service.method; fn()`) now gets the descriptive "has no CacheManager" error instead of a bare `TypeError` (#115).
* **`ZigguratModule.forRoot()` builds the `CacheManager` lazily.** It now uses `useFactory`, so invalid options throw when the module is compiled rather than when `forRoot()` is called (#115).
* **Shutdown releases what the cache started.** `CacheManager.close()` calls the new optional adapter `dispose()` on every layer, and `ZigguratModule` calls it on application shutdown, stopping `MemoryAdapter`'s `checkPeriodMs` timer. Clients passed to the Redis, Memcache and SQLite adapters are still yours to close (#119).
* **Default batch methods run at most 32 operations at a time.** `BaseCacheAdapter`'s `mget`/`mset`/`mdel` (inherited by `MemcacheAdapter` and custom adapters) no longer start one request per key at once; set the protected `batchConcurrency` to change the limit. `mset`/`mdel` now attempt every entry before rejecting with the first error (#116).
* **SQLite skips values JSON cannot represent.** A function or symbol value is now a no-op, as on `MemoryAdapter`, instead of failing the `NOT NULL` constraint and, in `mset`, rolling back the whole batch. `keys()` no longer lists corrupt rows (#115).
* **OTel instruments survive late SDK registration.** `instrumentCacheManager()` called before the global `MeterProvider` is registered now records metrics once it is, instead of recording nothing (#116).
* **Event listeners may return a value.** `Listener<T>` is now `(event: T) => unknown`, so listeners like `(e) => events.push(e)` compile (#117).

### Features

* add adapter dispose(), CacheManager.close() and a NestJS shutdown hook ([#119](https://github.com/camcima/ziggurat/issues/119)) ([556c0df](https://github.com/camcima/ziggurat/commit/556c0dfdf4dff1fefde8495388e9b380f1e1b7aa)), closes [#60](https://github.com/camcima/ziggurat/issues/60)

### Bug Fixes

* an already-expired write removes the existing value instead of leaving it readable ([#118](https://github.com/camcima/ziggurat/issues/118)) ([6bee894](https://github.com/camcima/ziggurat/commit/6bee8942ccda133ad5610eb7e7867afa7b6ed2ba))
* bound batch fan-out, survive late OTel SDK registration, document shared @Cached keys ([#116](https://github.com/camcima/ziggurat/issues/116)) ([30613ff](https://github.com/camcima/ziggurat/commit/30613ff065b922ec2e770ba80d4bad81ba48195d))
* **core:** accept value-returning event listeners and typecheck tests in CI ([#117](https://github.com/camcima/ziggurat/issues/117)) ([e354f0a](https://github.com/camcima/ziggurat/commit/e354f0a1958023e49f9e9fb0accb68aadc97f526))
* **core:** isolate MemoryAdapter keys from Object.prototype and gate the maxKeys sweep ([#113](https://github.com/camcima/ziggurat/issues/113)) ([9897c82](https://github.com/camcima/ziggurat/commit/9897c826d0fc92ae71267b5eee59c28050223d46))
* follow-ups from the second deepsec scan (sqlite, nestjs, ttl policy, otel) ([#115](https://github.com/camcima/ziggurat/issues/115)) ([b609ac7](https://github.com/camcima/ziggurat/commit/b609ac76e9c0809a4e8e31e4762f2448d02cbad7))

## [0.6.0](https://github.com/camcima/ziggurat/compare/v0.5.0...v0.6.0) (2026-12-03)

### ⚠ BREAKING CHANGES

* Node.js 20 is no longer supported; the minimum is now Node.js 22.

### Behavior changes

These changes alter what callers and custom adapters can observe:

* **`MemoryAdapter` `maxKeys` counts live entries.** Expired entries are now reclaimed before a new key is refused, so a cap filled by short-lived keys no longer blocks new keys until restart (#81). `keys()` no longer lists expired entries. `maxKeys` must be a positive integer and `checkPeriodMs` a finite, non-negative number; `maxKeys: 0` (which previously made every write throw) now throws at construction.
* **Memcache keys over 250 bytes reject.** Keys longer than memcached's limit (prefix included, measured in UTF-8 bytes) now reject with a `RangeError` before any request, instead of reading as silent misses. A `prefix` of 250 bytes or more throws at construction.
* **memjs client `expires` default is honored.** On a client created with a default `expires`, entries written without a TTL now record that default as their expiry, so `getTtl()` reports them as expiring rather than permanent and backfill bounds them accordingly. memcached was already expiring them.
* **Redis `clear()`/`keys()` with an ioredis `keyPrefix`.** They now find keys stored behind the client's `keyPrefix` (they previously matched nothing, so `clear()` silently deleted nothing). A client `keyPrefix` also counts as scoping, so an adapter without its own `prefix` can `clear()` the keys behind it.
* **Redis bulk deletes use `UNLINK`.** `mdel()` sends `UNLINK` in batches of 500 keys, and `clear()` deletes each `SCAN` page as it arrives. A failed batch rejects with an `AggregateError`.
* **SQLite corrupt rows are absent everywhere.** `has()` and `getTtl()` now agree with `get()`: a row whose value is not valid JSON reads as absent.
* **Write events require a successful write.** `set`, `delete`, `mset` and `mdel` events (and the OTel counters built on them) fire only when at least one layer accepted the write. A write every layer rejected emits only `error` events.
* **Backfill is bounded by the source layer's `maxTtlMs`.** A backfilled copy's TTL is now also capped by the source layer's `maxTtlMs`, when set.
* **`__proto__` keys are dropped on read.** Cached JSON read by the Redis, Memcache and SQLite adapters and by `MemoryAdapter` in `"json"` mode no longer carries `"__proto__"` keys, at any depth.
* **Event listeners.** An async listener's rejected promise is now swallowed like a synchronous throw, instead of becoming an unhandled rejection that can crash the process. Each `on()` call is its own registration: subscribing the same function twice delivers each event twice, and each unsubscribe function removes only its own registration. A listener added or removed during dispatch takes effect from the next event (snapshot semantics, as in Node's `EventEmitter`).
* **`@Cached()` without an injected `CacheManager`** rejects with a descriptive error instead of `TypeError: Cannot read properties of undefined (reading 'wrap')`. This happens on `useFactory`/`useValue` providers, instances created with `new`, and calls from the constructor.

### Features

* **core:** export `parseCachedJson(raw)`, a `JSON.parse` that drops `"__proto__"` keys, for custom adapters that store a value apart from its expiry.
* **core:** `Listener<T>` admits `Promise<void>`, so async listeners type-check explicitly.
* drop Node.js 20 support ([#96](https://github.com/camcima/ziggurat/issues/96)) ([da88676](https://github.com/camcima/ziggurat/commit/da8867642467b4e13f0f61f82d9489b05ed8c8a5))

### Bug Fixes

* adapter correctness fixes from the deepsec scan ([#104](https://github.com/camcima/ziggurat/issues/104)) ([8b00815](https://github.com/camcima/ziggurat/commit/8b00815a24158def0960a1ce5c5785c4ae3dad6e)), closes [#81](https://github.com/camcima/ziggurat/issues/81)
* core and NestJS fixes from the deepsec scan ([#106](https://github.com/camcima/ziggurat/issues/106)) ([a390758](https://github.com/camcima/ziggurat/commit/a390758ac730a87414a491d91831fdfcdb80920f))
* **core:** isolate async listener rejections and harden emitter registrations ([#105](https://github.com/camcima/ziggurat/issues/105)) ([6bf3251](https://github.com/camcima/ziggurat/commit/6bf32519583618afbd6eb94504ec1c880894d7ac))

## [0.5.0](https://github.com/camcima/ziggurat/compare/v0.4.0...v0.5.0) (2026-09-27)

### Features

* **nestjs:** declare NestJS 12 peer support ([#83](https://github.com/camcima/ziggurat/issues/83)) ([a00526a](https://github.com/camcima/ziggurat/commit/a00526a874ed7cd51ccff032e831f62c0bbd808e)), references [#76](https://github.com/camcima/ziggurat/issues/76)

## [0.4.0](https://github.com/camcima/ziggurat/compare/v0.3.0...v0.4.0) (2026-09-27)

### Behavior changes

These fixes change what callers and custom adapters can observe:

* **Coalescing covers the cache lookup.** With `stampede.coalesce` enabled, a `wrap()` for a key that already has one in progress joins it before doing its own lookup. Coalesced callers no longer read the cache themselves, so per-layer `hit`/`miss` events drop to one per shared operation, and `wrap:coalesce` can fire when the shared lookup turns out to be a hit.
* **Mutations fence in-flight `wrap()` calls.** A `set`, `delete`, `mset`, or `mdel` of a key stops any `wrap()` still in progress for it from writing its value to the cache. Its callers still receive the value, and later callers start a fresh operation. See "Mutations During a `wrap()`" in `docs/core-concepts.md` for what this does not cover.
* **`mget` rejects when every key fails.** `BaseCacheAdapter.mget` (used by the Memcache adapter and custom adapters) and `RedisAdapter.mget` now reject with an `AggregateError` instead of returning an empty map, so `CacheManager` reports the layer error and falls through. Partial failures still return partial results.
* **Malformed Redis/Memcache entries are misses.** A payload that is not a `{ value, expiresAt }` object reads as a miss for that key, instead of a hit carrying `undefined` or an exception that fails the batch. Values that serialize to nothing (functions, objects whose `toJSON()` returns `undefined`) now read back as misses.
* **SQLite `busyTimeoutMs`.** `0` now means no wait, replacing the connection's own timeout (better-sqlite3 defaults to 5000 ms). Negative, `NaN`, and infinite values throw.
* **`wrap:miss` timing.** The event fires when `wrap()` completes, so `durationMs` (and the OTel `ziggurat.cache.duration` histogram for `wrap`) includes writes awaited under `wrapWrites: "await"`. `factoryDurationMs` still covers the factory alone.

### Features

* **core:** export `decodeCacheEntry(raw)`, which parses and validates a JSON cache envelope for custom adapters.

### Bug Fixes

* **core:** make wrap() a per-key operation fenced by mutations ([#74](https://github.com/camcima/ziggurat/issues/74)) ([02d4a81](https://github.com/camcima/ziggurat/commit/02d4a817ab07e71b8c9a992cd13ce08f4d5db7ec))
* **core:** time wrap:miss to completion and qualify consistency guarantees ([#78](https://github.com/camcima/ziggurat/issues/78)) ([46322a6](https://github.com/camcima/ziggurat/commit/46322a6e07f33f99b682d25742c9b1d834266963))
* validate cache envelopes, surface total batch read failures, apply a zero SQLite busy timeout ([#77](https://github.com/camcima/ziggurat/issues/77)) ([80dec8f](https://github.com/camcima/ziggurat/commit/80dec8f502078f025352ccd21cebc731e7849af6))

## [0.3.0](https://github.com/camcima/ziggurat/compare/v0.2.0...v0.3.0) (2026-08-19)

### ⚠ BREAKING CHANGES

* RedisAdapter.clear()/flushAll() now throw when no
  prefix is configured; pass allowUnprefixedClear: true to keep wiping the
  whole database. Redis and Memcached reads no longer delete expired or
  corrupt keys. BaseCacheAdapter.mget returns partial results instead of
  rejecting. set(key, undefined) is a no-op on every adapter rather than
  storing, throwing, or being stored-but-unreadable. Backfilled entries
  now honor the target layer's defaultTtlMs instead of the source layer's
  remaining TTL.
* the CACHE_MANAGER token value changed from
  "CACHE_MANAGER" to "ZIGGURAT_CACHE_MANAGER". Code that hardcoded the
  string instead of importing the constant must be updated. The unused
  ZIGGURAT_OPTIONS export has been removed.

### Bug Fixes

* repair the release pipeline's changelog plugin resolution ([#55](https://github.com/camcima/ziggurat/issues/55)) ([5b6fb81](https://github.com/camcima/ziggurat/commit/5b6fb81f897d0b3d7660317a8afa491a2a5ebab6))
* resolve architecture review findings (H1-H3, M1-M6, L1-L6) ([#56](https://github.com/camcima/ziggurat/issues/56)) ([c744492](https://github.com/camcima/ziggurat/commit/c74449207292d4f5f37da80a71a3caa0cb4a1e9b))

### Continuous Integration

* require Node 22 for developing this repo, since pnpm 11 needs Node >= 22.13 ([4c0a23c](https://github.com/camcima/ziggurat/commit/4c0a23c9e0954cf63c30a41d4666035e8b84a981)). The published packages still support Node >= 20, verified in CI — see [CONTRIBUTING.md](CONTRIBUTING.md#node-versions).

## [0.2.0](https://github.com/camcima/ziggurat/compare/v0.1.2...v0.2.0) (2026-06-23)

### ⚠ BREAKING CHANGES

* **redis:** RedisAdapter.flushAll() previously called FLUSHDB,
destroying every key in the database. It now deletes only keys under
the adapter's prefix (same scope as clear()).

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
* **core:** defaultTtlMs is now a fallback (ttlMs ?? defaultTtlMs)
instead of overriding explicit TTLs. Use the new maxTtlMs option to cap
per-layer TTLs (e.g. short-lived L1 in multi-layer setups).

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>

### Features

* **core:** add checkPeriodMs, maxKeys, and close() to MemoryAdapter ([d1dc2b0](https://github.com/camcima/ziggurat/commit/d1dc2b07961af58ad2f4863bf775ad1c7be7dc5f))
* **core:** add json serialization mode to MemoryAdapter for cross-layer fidelity ([1b77216](https://github.com/camcima/ziggurat/commit/1b77216500f0d35afe0eb328e25c526063e197f7))
* **core:** add strictWrites option to surface total write failures ([7d79667](https://github.com/camcima/ziggurat/commit/7d7966745758ef10c94c3e43147ef74ca2394843))
* **core:** explicit ttlMs now wins over defaultTtlMs; add maxTtlMs cap ([c9376c0](https://github.com/camcima/ziggurat/commit/c9376c08b903a3ba369d50d4ea3c1f147f2fe7b5))
* **otel:** instrument mget, mset, and mdel events ([0e1d15e](https://github.com/camcima/ziggurat/commit/0e1d15e752f8b32b424751b0ea7c9a501a1c1829))
* **sqlite:** add purgeExpired() for proactive cleanup of expired rows ([d3b225b](https://github.com/camcima/ziggurat/commit/d3b225babbc9637c59f8e5f7c5315b35812b9d78))

### Bug Fixes

* **core:** allow overwriting existing keys when MemoryAdapter is at maxKeys capacity ([69eb255](https://github.com/camcima/ziggurat/commit/69eb2558d13d77907909598912d2f6e25a965013))
* **core:** emit error events when backfill writes fail ([ae13328](https://github.com/camcima/ziggurat/commit/ae13328f8f8a9c74a4f61fff3c613edccb44fd27))
* **core:** reject non-finite ttlMs in resolveTtl ([ff93e29](https://github.com/camcima/ziggurat/commit/ff93e299c2579bbb0cb8b39bdc4d4bc2be80beab))
* **core:** skip storing undefined in MemoryAdapter json mode for has() consistency ([4060bb7](https://github.com/camcima/ziggurat/commit/4060bb7a9099bad4fa1e0f8fffd1c623cdaf89ea))
* **core:** validate non-empty layers, copy layer array, harden stampede defaults ([37fc26f](https://github.com/camcima/ziggurat/commit/37fc26f2ef89f3813b1c3270787be23be8fe3b7c))
* declare node >=20 engines in published packages, correct README badge ([768951e](https://github.com/camcima/ziggurat/commit/768951ec99ffca4355d66ef2a90cced1eaee18c0))
* **lint:** drop redundant type assertions flagged by typescript-eslint 8.59 ([27da5ac](https://github.com/camcima/ziggurat/commit/27da5ac3c57f32205057266dc6ff19b2771d90d9))
* **memcache:** send TTLs over 30 days as absolute unix timestamps ([938dda0](https://github.com/camcima/ziggurat/commit/938dda0a0a2ac4e0a96c6633de22eaa252702f8b))
* **memcache:** treat corrupt cache entries as misses in get ([3ebf634](https://github.com/camcima/ziggurat/commit/3ebf634ae17f52b50ee29abdd51f02f75252be17))
* **nestjs:** allow NestJS 11 in peer dependency range ([bab7ea1](https://github.com/camcima/ziggurat/commit/bab7ea1d8e13429192eb9d165066c1109b0da88b))
* **nestjs:** preserve Reflect metadata when @Cached wraps a method ([e735cdf](https://github.com/camcima/ziggurat/commit/e735cdf2bef14dea0ded77ddc6239e6cadefa490))
* **otel:** tag hit/miss counters with cache.operation for consistent aggregation ([65b37c9](https://github.com/camcima/ziggurat/commit/65b37c9485d637f63db20f389261e9037b026589))
* **redis:** escape glob metacharacters in prefix for SCAN MATCH ([cd837bc](https://github.com/camcima/ziggurat/commit/cd837bcd655ecfe9869240b4ca1bf119e7048765))
* **redis:** flushAll no longer wipes the whole database ([deac8ca](https://github.com/camcima/ziggurat/commit/deac8cae4645823487f2f83af8d745c2f6df9c2d))
* **redis:** round fractional TTLs up — PSETEX requires integer milliseconds ([07ab322](https://github.com/camcima/ziggurat/commit/07ab3223f7d060081d37945617985505c4b568ed))
* **redis:** treat corrupt cache entries as misses in get and mget ([09bd0f1](https://github.com/camcima/ziggurat/commit/09bd0f1d3746a5a5d9f6d30890c66ffeab95f583))
* **sqlite:** chunk mget/mdel to respect SQLite bind-variable limits ([759509a](https://github.com/camcima/ziggurat/commit/759509a7c402f853cae98faf75207797703a677e))
* **sqlite:** treat corrupt cache entries as misses in get and mget ([643beb5](https://github.com/camcima/ziggurat/commit/643beb5e6657f37053d28fc1b8b1652df6a55891))

## [0.1.3](https://github.com/camcima/ziggurat/compare/v0.1.2...v0.1.3) (2026-04-30)

### Bug Fixes

* **lint:** drop redundant type assertions flagged by typescript-eslint 8.59 ([27da5ac](https://github.com/camcima/ziggurat/commit/27da5ac3c57f32205057266dc6ff19b2771d90d9))

## [0.1.2](https://github.com/camcima/ziggurat/compare/v0.1.1...v0.1.2) (2026-04-06)

### Bug Fixes

* **ci:** use correct osv-scanner-action path and pin to v2.3.5 ([2cc3528](https://github.com/camcima/ziggurat/commit/2cc3528af6117864aa7a1fcd5b36590c5609ad4a))
* remove duplicate publish hook from release-it config ([4096fe7](https://github.com/camcima/ziggurat/commit/4096fe7458826e863982516343382ae8a4bbda6f))
* scope CI badge to main branch only ([f59eb2b](https://github.com/camcima/ziggurat/commit/f59eb2bfef52671c3d67da214bf7da5e98a20a45))
* use per-format types conditions in exports map to fix FalseESM ([e29a6ae](https://github.com/camcima/ziggurat/commit/e29a6ae7a026485c5f4ff6e280da98493ed20b6c))
