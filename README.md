<div align="center">

<picture>
  <img alt="ziggurat" src="assets/logo.svg" width="520">
</picture>

<br>

[![CI](https://github.com/camcima/ziggurat/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/camcima/ziggurat/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/camcima/ziggurat/graph/badge.svg)](https://codecov.io/gh/camcima/ziggurat)
[![npm version](https://img.shields.io/npm/v/@ziggurat-cache/core)](https://www.npmjs.com/package/@ziggurat-cache/core)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.5%2B-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-green.svg)](https://nodejs.org/)

</div>

**Layered caching for TypeScript.** Serve hot reads from process memory, share everything else through Redis, Memcached or SQLite, and turn a thundering herd of cache misses into a single database query.

```ts
const user = await cache.wrap(`user:${id}`, () => db.users.findById(id));
```

That one line checks every cache layer in order, backfills the faster layers on the way out, calls `db.users.findById` just once per process no matter how many requests arrive for the same key at the same moment, and keeps working when a cache backend goes down.

## Why Ziggurat?

Every caching setup ends up trading speed against reach:

- **An in-memory cache is fast but private.** Each instance warms up on its own, starts cold after every deploy, and can't share what it learned with its neighbors.
- **A shared cache like Redis is shared but remote.** Every read pays a network round trip, the busiest keys hammer one server, and an outage turns into a flood of database traffic.
- **Hand-rolling both is subtle.** Two-level caching looks simple until you deal with TTLs that drift apart, stampedes on hot keys, partial outages, and stale copies that outlive their source.

Ziggurat gives you the layered setup as one small API, with those edge cases handled and tested. Like its namesake, it is built in tiers: the smallest, fastest layer on top, and broader, more durable ones beneath it.

```mermaid
flowchart TB
    subgraph C["App instance C"]
        C1["L1 · memory"]
    end
    subgraph B["App instance B"]
        B1["L1 · memory"]
    end
    subgraph A["App instance A"]
        A1["L1 · memory"]
    end
    C1 --> L2
    B1 --> L2
    A1 --> L2
    L2[("L2 · shared Redis / Memcached")] -. "on a miss" .-> DB[("Database / API")]
```

## How a read works

```mermaid
flowchart TD
    R(["cache.wrap(key, factory)"]) --> L1{"L1 · memory"}
    L1 -- hit --> V(["return value"])
    L1 -- miss --> L2{"L2 · Redis"}
    L2 -- hit --> BF["backfill L1 under L1's own TTL"] --> V
    L2 -- miss --> F["run factory once"] --> W["write to every layer"] --> V
```

- **Hot keys never leave the process.** An L1 hit is an in-memory lookup: no network hop, and by default no serialization.
- **The shared layer absorbs everyone else's misses.** A value computed by one instance is a cache hit for all the others, so a fresh deploy or a new instance warms up from Redis instead of from your database.
- **Each layer keeps its own staleness budget.** Give memory 30 seconds and Redis 10 minutes; a value backfilled from Redis gets L1's policy, capped by the remaining lifetime of the copy it came from.
- **Mix and match backends.** Memory + Redis, memory + Memcached, memory + SQLite for a persistent local cache, or three tiers at once. Any other store can join the stack by extending `BaseCacheAdapter` and implementing four methods.

## Dogpile protection built in

When a popular key expires, every request in flight misses at once and races to rebuild it: a **cache stampede**, also called a _dogpile_ or _thundering herd_. That is how a cache meant to protect the database ends up knocking it over.

Ziggurat coalesces concurrent `wrap()` calls for the same key. The first caller does the work, and everyone else waits for its result:

```mermaid
sequenceDiagram
    participant R1 as Request 1
    participant R2 as Requests 2…100
    participant Z as Ziggurat
    participant DB as Database
    R1->>Z: wrap("product:42")
    Z->>DB: query (once)
    R2->>Z: wrap("product:42")
    Note over Z: joins the in-flight call, no second query
    DB-->>Z: row
    Z-->>R1: value
    Z-->>R2: same value
```

- **100 concurrent requests in a process, 1 query.** Coalescing is on by default and needs no locks or extra infrastructure.
- **Errors fan out the same way.** If the factory fails, every waiting caller gets the error, and the next call starts fresh instead of caching the failure.
- **Writes win over stale computations.** A `set` or `delete` that lands while a value is being computed stops that value from being written over the newer data.

Coalescing works within one `CacheManager`, so ten instances can each run the factory once for the same key. Combined with a shared L2 that is usually plenty, since the instances that miss slightly later hit the value the first one wrote. Cross-process stampede protection (TTL jitter, early refresh, an optional distributed lock) is tracked in [#62](https://github.com/camcima/ziggurat/issues/62).

## Built for production

- **Fails soft.** A layer that errors is skipped, and the read falls through to the next layer or the factory, so a Redis outage slows you down instead of taking you down. Give the client a command timeout so a hung backend errors promptly (see the [Redis guide](docs/redis-adapter.md#set-a-command-timeout)). Opt into `strictWrites` when you need writes to fail loudly.
- **Observable.** Typed events for hits, misses, per-layer latency, backfills, coalescing and errors, plus an optional [`@ziggurat-cache/otel`](packages/otel) package that turns them into OpenTelemetry metrics. With no listeners attached, events cost nothing.
- **Defensive by default.** Corrupt or foreign entries in a shared store read as misses instead of crashing a request, and decoded values can't carry prototype-pollution keys.
- **Typed end to end.** `wrap()` returns your factory's type and `get<T>()` a typed `CacheEntry<T>`, with no `any` casts to sprinkle around.
- **Batch-aware.** `mget`, `mset` and `mdel` work across all layers, with backfill for multi-key reads.
- **NestJS-ready.** Register `ZigguratModule` once and cache any service method with `@Cached()`.

### When it fits

Ziggurat shines for read-heavy data that is expensive to fetch or compute and can tolerate seconds to minutes of staleness: user profiles, product catalogs, configuration, permission lookups, third-party API responses. It is a cache, not a database. If every read must reflect the very latest write across all instances, read from the source of truth instead.

## Packages

| Package                                         | Description                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| [`@ziggurat-cache/core`](packages/core)         | CacheManager, MemoryAdapter, BaseCacheAdapter, and all core types  |
| [`@ziggurat-cache/redis`](packages/redis)       | Redis adapter using `ioredis`                                      |
| [`@ziggurat-cache/memcache`](packages/memcache) | Memcached adapter using `memjs`                                    |
| [`@ziggurat-cache/sqlite`](packages/sqlite)     | SQLite adapter using `better-sqlite3` for persistent local caching |
| [`@ziggurat-cache/nestjs`](packages/nestjs)     | NestJS module and `@Cached()` decorator                            |
| [`@ziggurat-cache/otel`](packages/otel)         | OpenTelemetry instrumentation (counters, histograms)               |

## Quick Start

### Installation

```bash
# Core package (includes MemoryAdapter)
npm install @ziggurat-cache/core

# Optional: Redis adapter
npm install @ziggurat-cache/redis ioredis

# Optional: Memcached adapter
npm install @ziggurat-cache/memcache memjs

# Optional: SQLite adapter (persistent local cache)
npm install @ziggurat-cache/sqlite better-sqlite3

# Optional: NestJS integration
npm install @ziggurat-cache/nestjs

# Optional: OpenTelemetry instrumentation
npm install @ziggurat-cache/otel @opentelemetry/api
```

### Basic Usage

```ts
import { CacheManager, MemoryAdapter } from "@ziggurat-cache/core";

const cache = new CacheManager({
  namespace: "users",
  layers: [new MemoryAdapter({ defaultTtlMs: 300_000 })],
});

// wrap: fetch from cache or compute and cache
// Key is stored as "users:profile:42"
const user = await cache.wrap(`profile:${userId}`, async () =>
  db.users.findById(userId),
);
```

### Multi-Layer Caching

Each adapter manages its own TTL — memory expires fast, Redis holds data longer:

```ts
import { CacheManager, MemoryAdapter } from "@ziggurat-cache/core";
import { RedisAdapter } from "@ziggurat-cache/redis";
import Redis from "ioredis";

const cache = new CacheManager({
  namespace: "products",
  layers: [
    new MemoryAdapter({ maxTtlMs: 30_000 }), // L1: capped at 30s
    new RedisAdapter({ client: new Redis(), defaultTtlMs: 600_000 }), // L2: 10min TTL
  ],
});

// L1 miss → L2 hit → value returned + L1 backfilled under L1's own TTL policy
const product = await cache.wrap(id, async () => api.getProduct(id));
```

### NestJS

```ts
// app.module.ts
import { Module } from "@nestjs/common";
import { ZigguratModule } from "@ziggurat-cache/nestjs";
import { MemoryAdapter } from "@ziggurat-cache/core";

@Module({
  imports: [
    ZigguratModule.forRoot({
      layers: [new MemoryAdapter()],
    }),
  ],
})
export class AppModule {}

// user.service.ts
import { Injectable } from "@nestjs/common";
import { Cached } from "@ziggurat-cache/nestjs";

@Injectable()
export class UserService {
  @Cached({
    key: (id: string) => `user:profile:${id}`,
    ttlMs: 300_000,
  })
  async getUserProfile(id: string) {
    return this.db.users.findById(id);
  }
}
```

## Documentation

See the [docs](docs/) directory for detailed guides:

- [Getting Started](docs/getting-started.md) — Installation, first cache, and core concepts
- [Core Concepts](docs/core-concepts.md) — Layers, backfill, stampede protection explained
- [API Reference](docs/api-reference.md) — Complete API for all packages
- [Custom Adapters](docs/custom-adapters.md) — How to build your own `CacheAdapter`
- [Redis Adapter](docs/redis-adapter.md) — Configuration, serialization, and production tips
- [Memcache Adapter](docs/memcache-adapter.md) — Memcached configuration and limitations
- [SQLite Adapter](docs/sqlite-adapter.md) — Persistent local caching with SQLite
- [NestJS Integration](docs/nestjs-integration.md) — Module setup, decorators, and async configuration
- [Advanced Usage](docs/advanced-usage.md) — Error handling, performance tuning, observability, and patterns

## Requirements

- Node.js >= 22 — verified in CI by loading the built bundles on Node 22 and 24
- TypeScript >= 5.x (recommended)

Contributing to this repository needs Node.js >= 22.13, since pnpm 11 does not run below that. See [CONTRIBUTING.md](CONTRIBUTING.md#node-versions).

## Development

```bash
# Clone and install
git clone https://github.com/camcima/ziggurat.git
cd ziggurat
pnpm install

# Build all packages
pnpm build

# Run tests
pnpm test

# Lint and format
pnpm lint
pnpm format:check
```

## Security

### CI

| Tool            | Purpose                                                      | Workflow                      |
| --------------- | ------------------------------------------------------------ | ----------------------------- |
| **CodeQL**      | Static analysis for security vulnerabilities                 | `ci.yml` — push, PR, weekly   |
| **OSV-Scanner** | Dependency vulnerability scanning (whole lockfile, blocking) | `ci.yml` — push, PR, weekly   |
| **Semgrep**     | Code security patterns and bug detection                     | `ci.yml` — push, PR, weekly   |
| **Dependabot**  | Automated dependency and Actions updates                     | `dependabot.yml` — weekly PRs |

### Local (Lefthook)

**Gitleaks** runs via Lefthook on every commit (staged changes) and every push (the commits being pushed), when [Gitleaks](https://github.com/gitleaks/gitleaks#installing) is installed locally; without it the hooks skip the scan.

### Manual Local Checks

```bash
# Run all local security checks
pnpm security

# Dependency audit (production only)
pnpm security:audit

# Full dependency audit (all deps)
pnpm audit

# Secret scanning
pnpm security:secrets

# Gitleaks on staged files only
gitleaks git --pre-commit --staged --redact --no-banner
```

## Contributing

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, commit message conventions, and workflow guidelines.

## GitHub Topics

If you maintain a fork or related repository, consider adding these topics for discoverability:

`cache`, `caching`, `multi-layer-cache`, `stampede-protection`, `dogpile-prevention`, `typescript`, `nodejs`, `redis`, `memcached`, `sqlite`

## License

MIT
