/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import { Inject } from "@nestjs/common";
import type { CacheManager } from "@ziggurat-cache/core";
import { CACHE_MANAGER } from "./constants.js";

export interface CachedDecoratorOptions {
  key: (...args: any[]) => string;
  ttlMs?: number;
}

export function Cached(options: CachedDecoratorOptions): MethodDecorator {
  const injectCacheManager = Inject(CACHE_MANAGER);

  return (
    target: object,
    propertyKey: string | symbol,
    descriptor: PropertyDescriptor,
  ) => {
    const originalMethod = descriptor.value as (...args: any[]) => Promise<any>;
    const cacheManagerKey = `__ziggurat_cache_manager__`;

    injectCacheManager(target, cacheManagerKey);

    const wrapped = async function (this: any, ...args: any[]) {
      const cacheManager: CacheManager | undefined = this[cacheManagerKey];
      if (cacheManager === undefined) {
        // Nest property-injects the manager only into class providers it
        // constructs itself. useFactory/useValue providers, instances built
        // with `new`, and calls made from the constructor never receive it.
        throw new Error(
          `@Cached() on ${String(this?.constructor?.name ?? "<unknown>")}.${String(propertyKey)} has no CacheManager. ` +
            "Nest injects it only into class providers it instantiates (providers: [MyService]), after construction. " +
            "useFactory/useValue providers, instances created with `new`, and calls from the constructor are not supported. " +
            "In unit tests, build the service through Test.createTestingModule with ZigguratModule, " +
            `or assign a CacheManager to instance["${cacheManagerKey}"].`,
        );
      }
      const cacheKey = options.key(...args);

      return cacheManager.wrap(
        cacheKey,
        () => originalMethod.apply(this, args),
        options.ttlMs,
      );
    };

    // Preserve metadata stamped on the original method by other decorators
    // (NestJS route decorators, @SetMetadata, etc.).
    if (typeof Reflect.getMetadataKeys === "function") {
      for (const metadataKey of Reflect.getMetadataKeys(originalMethod)) {
        Reflect.defineMetadata(
          metadataKey,
          Reflect.getMetadata(metadataKey, originalMethod),
          wrapped,
        );
      }
    }

    // Preserve the original method name for stack traces / logging.
    Object.defineProperty(wrapped, "name", {
      value: String(propertyKey),
      configurable: true,
    });

    descriptor.value = wrapped;
    return descriptor;
  };
}
