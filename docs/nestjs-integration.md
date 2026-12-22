# NestJS Integration

The `@ziggurat-cache/nestjs` package provides first-class NestJS support with a dynamic module for dependency injection and a `@Cached()` method decorator for declarative caching.

## Installation

```bash
npm install @ziggurat-cache/core @ziggurat-cache/nestjs
```

Peer dependencies: `@nestjs/common` >= 10.x, `@nestjs/core` >= 10.x, `reflect-metadata`.

## Module Registration

### `forRoot` — Synchronous

Use when your cache configuration is known at import time:

```ts
import { Module } from '@nestjs/common';
import { ZigguratModule } from '@ziggurat-cache/nestjs';
import { MemoryAdapter } from '@ziggurat-cache/core';

@Module({
  imports: [
    ZigguratModule.forRoot({
      layers: [new MemoryAdapter()],
    }),
  ],
})
export class AppModule {}
```

### `forRootAsync` — Asynchronous

Use when your configuration depends on other providers (e.g., `ConfigService`, environment variables):

```ts
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ZigguratModule } from '@ziggurat-cache/nestjs';
import { MemoryAdapter } from '@ziggurat-cache/core';
import { RedisAdapter } from '@ziggurat-cache/redis';
import Redis from 'ioredis';

@Module({
  imports: [
    ConfigModule.forRoot(),
    ZigguratModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        layers: [
          new MemoryAdapter({
            defaultTtlMs: config.get<number>('CACHE_DEFAULT_TTL', 300_000),
          }),
          new RedisAdapter({
            client: new Redis(config.get<string>('REDIS_URL')),
            prefix: 'myapp:',
          }),
        ],
        stampede: {
          coalesce: config.get<boolean>('CACHE_COALESCE', true),
        },
      }),
    }),
  ],
})
export class AppModule {}
```

### Global Registration

Both `forRoot` and `forRootAsync` register the module **globally**. The `CacheManager` is available for injection in any module without re-importing `ZigguratModule`.

Register it **once**, in the root module. Each `forRoot()` call creates its own `CacheManager`, and Nest does not deduplicate them, so a second registration in a feature module gives that module a different manager from the rest of the app. The two managers share the backend but not stampede protection, so concurrent misses for one key can run the factory once per manager. Multiple independently configured caches are not supported yet.

### Shutdown

When the application closes (`app.close()`, or a signal after `app.enableShutdownHooks()`), `ZigguratModule` calls `CacheManager.close()`, which waits up to 5 seconds for background cache writes, then stops what the layers started, such as `MemoryAdapter`'s `checkPeriodMs` timer. Clients you passed to adapters, like an ioredis instance, are not closed by the module; close them in your own shutdown hook.

## The `@Cached()` Decorator

The `@Cached()` decorator wraps a service method with `CacheManager.wrap()`. It:

1. Computes a cache key from the method arguments.
2. Checks the cache. On a hit, returns the cached value without executing the method body.
3. On a miss, executes the original method, caches the result, and returns it.
4. Includes stampede protection — concurrent calls for the same key share a single execution.

### Basic Usage

```ts
import { Injectable } from '@nestjs/common';
import { Cached } from '@ziggurat-cache/nestjs';

@Injectable()
export class UserService {
  @Cached({
    key: (id: string) => `user:profile:${id}`,
    ttlMs: 300_000, // 5 minutes
  })
  async getUserProfile(id: string) {
    // Only executes on cache miss
    return this.db.users.findById(id);
  }
}
```

### Requirements

The decorator receives the `CacheManager` through Nest property injection, and Nest performs that only for **class providers it instantiates** (`providers: [UserService]`), after the constructor returns. A decorated method rejects with a descriptive error when called:

- on a `useFactory` or `useValue` provider,
- on an instance created with `new` (for example in a plain unit test; see [Testing](#testing)),
- from the class constructor,
- through a detached reference (`const fn = service.getUser; fn(id)`, or `ids.map(service.getUser)`), which leaves the method without its instance.

Only instance methods can be decorated. Applying `@Cached()` to a static method or an accessor throws when the class is defined.

### Options

| Property | Type                         | Description                                                                                                            |
| -------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `key`    | `(...args: any[]) => string` | Receives the method's arguments and returns the cache key string.                                                      |
| `ttlMs`  | `number`                     | _(optional)_ TTL in milliseconds. Omit for no expiration. `NaN` or an infinite value throws when the class is defined. |

### Multi-Argument Key Functions

The key function receives all method arguments:

```ts
@Injectable()
export class SearchService {
  @Cached({
    // Encode caller-supplied fragments so distinct inputs can't collide on
    // the ":" separator (see "Namespace" in core-concepts.md).
    key: (query: string, page: number) =>
      `search:${encodeURIComponent(query)}:page:${encodeURIComponent(page)}`,
    ttlMs: 60_000,
  })
  async search(query: string, page: number) {
    return this.searchEngine.query(query, { page });
  }
}
```

### Key Design Tips

- Include enough context to be unique: `user:${id}` not just `${id}`.
- Keys are shared by every `@Cached()` method in the app, and by direct `CacheManager` calls. `ZigguratModule` registers a single global manager, and the decorator adds nothing to the key you return. Two methods whose key functions return the same string read each other's entries, and a concurrent miss on one can return the value computed by the other. Prefix keys with what the method returns, e.g. `user:profile:${id}` and `user:admin:${id}`, never a bare `user:${id}` in both.
- If the result depends on who is asking (tenant, locale, permissions), put that in the key too.
- Use consistent separators (`:` is conventional for cache keys).
- For complex arguments, consider hashing: `results:${hash(JSON.stringify(filters))}`.

## Manual Injection

If you need direct access to the `CacheManager` instead of using the decorator, inject it with the `CACHE_MANAGER` token:

```ts
import { Injectable, Inject } from '@nestjs/common';
import { CACHE_MANAGER } from '@ziggurat-cache/nestjs';
import type { CacheManager } from '@ziggurat-cache/core';

@Injectable()
export class AnalyticsService {
  constructor(@Inject(CACHE_MANAGER) private cache: CacheManager) {}

  async getDashboardData(orgId: string) {
    return this.cache.wrap(
      `dashboard:${orgId}`,
      async () => {
        const [users, revenue, activity] = await Promise.all([
          this.getUsers(orgId),
          this.getRevenue(orgId),
          this.getActivity(orgId),
        ]);
        return { users, revenue, activity };
      },
      120_000, // 2 minutes
    );
  }
}
```

## Cache Invalidation

To invalidate cached data (e.g., after a mutation), inject the `CacheManager` and call `delete`:

```ts
@Injectable()
export class UserService {
  constructor(@Inject(CACHE_MANAGER) private cache: CacheManager) {}

  @Cached({
    key: (id: string) => `user:profile:${id}`,
    ttlMs: 300_000,
  })
  async getUserProfile(id: string) {
    return this.db.users.findById(id);
  }

  async updateUserProfile(id: string, data: UpdateUserDto) {
    await this.db.users.update(id, data);
    // Invalidate the cached profile
    await this.cache.delete(`user:profile:${id}`);
  }
}
```

## Testing

In tests, you can provide a mock or real `CacheManager` using NestJS testing utilities:

```ts
import { Test } from '@nestjs/testing';
import { CACHE_MANAGER } from '@ziggurat-cache/nestjs';
import { CacheManager, MemoryAdapter } from '@ziggurat-cache/core';

const module = await Test.createTestingModule({
  providers: [
    UserService,
    {
      provide: CACHE_MANAGER,
      useValue: new CacheManager({
        layers: [new MemoryAdapter()],
      }),
    },
  ],
}).compile();

const service = module.get(UserService);
```
