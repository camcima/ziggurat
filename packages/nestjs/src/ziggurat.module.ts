/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument */
import {
  Inject,
  Module,
  type DynamicModule,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { CacheManager, type CacheManagerOptions } from "@ziggurat-cache/core";
import { CACHE_MANAGER } from "./constants.js";

export interface ZigguratModuleAsyncOptions {
  imports?: any[];
  useFactory: (
    ...args: any[]
  ) => CacheManagerOptions | Promise<CacheManagerOptions>;
  inject?: any[];
}

@Module({})
export class ZigguratModule implements OnApplicationShutdown {
  constructor(
    @Inject(CACHE_MANAGER) private readonly cacheManager: CacheManager,
  ) {}

  /**
   * Release what the cache layers started (such as MemoryAdapter's expiry
   * timer) when the app closes. Clients passed to adapters stay open.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.cacheManager.close();
  }

  static forRoot(options: CacheManagerOptions): DynamicModule {
    return {
      module: ZigguratModule,
      global: true,
      providers: [
        // A factory, not useValue: Nest serializes dynamic-module metadata to
        // build module tokens, and a live manager would drag every adapter's
        // client handle (and its credentials) into that string.
        {
          provide: CACHE_MANAGER,
          useFactory: () => new CacheManager(options),
        },
      ],
      exports: [CACHE_MANAGER],
    };
  }

  static forRootAsync(options: ZigguratModuleAsyncOptions): DynamicModule {
    return {
      module: ZigguratModule,
      global: true,
      imports: options.imports ?? [],
      providers: [
        {
          provide: CACHE_MANAGER,
          useFactory: async (...args: any[]) => {
            const config = await options.useFactory(...args);
            return new CacheManager(config);
          },
          inject: options.inject ?? [],
        },
      ],
      exports: [CACHE_MANAGER],
    };
  }
}
