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
    // For a static member, target is the class itself; for an instance
    // member, it is the prototype.
    const isStatic = typeof target === "function";
    const site = `@Cached() on ${
      isStatic
        ? (target as { name: string }).name
        : (target.constructor as { name: string }).name
    }.${String(propertyKey)}`;
    // Rejected before Inject() runs: for a static member Nest would record
    // the injection on target.constructor, i.e. the global Function.
    if (isStatic) {
      throw new Error(
        `${site}: static methods are not supported. Nest injects the CacheManager only into instances of class providers.`,
      );
    }
    if (typeof descriptor.value !== "function") {
      throw new Error(`${site}: only methods can be decorated, not accessors.`);
    }

    const originalMethod = descriptor.value as (...args: any[]) => Promise<any>;
    const cacheManagerKey = `__ziggurat_cache_manager__`;

    injectCacheManager(target, cacheManagerKey);

    const wrapped = async function (this: any, ...args: any[]) {
      // `this` is undefined when the method is called detached
      // (`const fn = service.method; fn()`, `ids.map(service.method)`).
      const cacheManager: CacheManager | undefined = this?.[cacheManagerKey];
      if (cacheManager === undefined) {
        // Nest property-injects the manager only into class providers it
        // constructs itself. useFactory/useValue providers, instances built
        // with `new`, and calls made from the constructor never receive it.
        throw new Error(
          `@Cached() on ${String(this?.constructor?.name ?? "<unknown>")}.${String(propertyKey)} has no CacheManager. ` +
            "Nest injects it only into class providers it instantiates (providers: [MyService]), after construction. " +
            "useFactory/useValue providers, instances created with `new`, and calls from the constructor are not supported. " +
            "Call the method on its instance (service.method(...)), not through a detached reference. " +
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
