import 'reflect-metadata';
import { describe, it, expect, beforeEach } from 'vitest';
import { Test } from '@nestjs/testing';
import { Injectable, SetMetadata } from '@nestjs/common';
import { PROPERTY_DEPS_METADATA } from '@nestjs/common/constants.js';
import { ZigguratModule } from '../../src/ziggurat.module.js';
import { Cached } from '../../src/cached.decorator.js';
import { CACHE_MANAGER } from '../../src/constants.js';
import { CacheManager, MemoryAdapter } from '@ziggurat-cache/core';

describe('@Cached() decorator', () => {
  let cacheManager: CacheManager;

  @Injectable()
  class TestService {
    callCount = 0;

    @Cached({
      key: (id: string) => `test:${id}`,
      ttlMs: 60000,
    })
    async getData(id: string): Promise<string> {
      this.callCount++;
      return `data-for-${id}`;
    }

    @Cached({
      key: (a: number, b: number) => `sum:${a}:${b}`,
    })
    async getSum(a: number, b: number): Promise<number> {
      this.callCount++;
      return a + b;
    }
  }

  let service: TestService;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ZigguratModule.forRoot({
          layers: [new MemoryAdapter()],
        }),
      ],
      providers: [TestService],
    }).compile();

    service = module.get(TestService);
    cacheManager = module.get(CACHE_MANAGER);
  });

  it('should cache the result of a method call', async () => {
    const result1 = await service.getData('123');
    const result2 = await service.getData('123');

    expect(result1).toBe('data-for-123');
    expect(result2).toBe('data-for-123');
    expect(service.callCount).toBe(1);
  });

  it('should invoke the method on cache miss', async () => {
    const result = await service.getData('456');
    expect(result).toBe('data-for-456');
    expect(service.callCount).toBe(1);
  });

  it('should use the key function with method arguments', async () => {
    await service.getData('abc');
    const cached = await cacheManager.get<string>('test:abc');
    expect(cached).not.toBeNull();
    expect(cached!.value).toBe('data-for-abc');
  });

  it('should apply TTL when specified', async () => {
    await service.getData('ttl-test');
    const cached = await cacheManager.get<string>('test:ttl-test');
    expect(cached!.expiresAt).toBeTypeOf('number');
  });

  it('should handle multiple arguments in key function', async () => {
    const result = await service.getSum(3, 4);
    expect(result).toBe(7);

    const cached = await cacheManager.get<number>('sum:3:4');
    expect(cached!.value).toBe(7);
  });

  it('should use different cache keys for different arguments', async () => {
    await service.getData('x');
    await service.getData('y');

    expect(service.callCount).toBe(2);

    const cachedX = await cacheManager.get<string>('test:x');
    const cachedY = await cacheManager.get<string>('test:y');
    expect(cachedX!.value).toBe('data-for-x');
    expect(cachedY!.value).toBe('data-for-y');
  });

  it('preserves Reflect metadata and method name when wrapping', () => {
    class Service {
      @Cached({ key: (id: string) => `k:${id}` })
      @SetMetadata('roles', ['admin'])
      @SetMetadata('scope', 'read')
      async find(id: string): Promise<string> {
        return id;
      }
    }
    const descriptor = Object.getOwnPropertyDescriptor(Service.prototype, 'find');
    const wrapped = descriptor!.value as (id: string) => Promise<string>;
    expect(Reflect.getMetadata('roles', wrapped)).toEqual(['admin']);
    expect(Reflect.getMetadata('scope', wrapped)).toBe('read');
    expect(wrapped.name).toBe('find');
  });

  describe('without an injected CacheManager', () => {
    it('rejects with an error that names the decorator and the fix', async () => {
      // e.g. a plain unit test, or a useFactory/useValue provider
      const manual = new TestService();
      await expect(manual.getData('1')).rejects.toThrow(
        /@Cached\(\) on TestService\.getData has no CacheManager/,
      );
      expect(manual.callCount).toBe(0);
    });

    it('rejects with the same guidance when the method is called detached', async () => {
      const detached = service.getData;
      await expect(detached('1')).rejects.toThrow(
        /@Cached\(\) on <unknown>\.getData has no CacheManager.*on its instance/s,
      );
    });

    it('works once a CacheManager is assigned explicitly', async () => {
      const manual = new TestService();
      Object.assign(manual, {
        __ziggurat_cache_manager__: new CacheManager({
          layers: [new MemoryAdapter()],
        }),
      });
      await manual.getData('1');
      await manual.getData('1');
      expect(manual.callCount).toBe(1);
    });

    it('rejects for a useFactory provider, which Nest never property-injects', async () => {
      const module = await Test.createTestingModule({
        imports: [ZigguratModule.forRoot({ layers: [new MemoryAdapter()] })],
        providers: [{ provide: TestService, useFactory: () => new TestService() }],
      }).compile();
      await expect(module.get(TestService).getData('1')).rejects.toThrow(/has no CacheManager/);
    });
  });

  describe('unsupported targets', () => {
    it('throws at decoration time on a static method', () => {
      expect(() => {
        class WithStatic {
          @Cached({ key: () => 'k' })
          static async load(): Promise<number> {
            return 1;
          }
        }
        return WithStatic;
      }).toThrow(/@Cached\(\) on WithStatic\.load: static methods/);
    });

    it('does not register DI metadata on the global Function', () => {
      const injected = (): number =>
        ((Reflect.getMetadata(PROPERTY_DEPS_METADATA, Function) as unknown[] | undefined) ?? [])
          .length;
      const before = injected();
      expect(() => {
        class WithStatic {
          @Cached({ key: () => 'k' })
          static async load(): Promise<number> {
            return 1;
          }
        }
        return WithStatic;
      }).toThrow();
      expect(injected()).toBe(before);
    });

    it('throws at decoration time on an accessor', () => {
      expect(() => {
        class WithGetter {
          @Cached({ key: () => 'k' })
          get value(): Promise<number> {
            return Promise.resolve(1);
          }
        }
        return WithGetter;
      }).toThrow(/@Cached\(\) on WithGetter\.value: only methods/);
    });
  });

  it('does not deadlock when an override calls super with the same key', async () => {
    @Injectable()
    class Base {
      @Cached({ key: (id: string) => `shared:${id}` })
      async find(id: string): Promise<string> {
        return `row-${id}`;
      }
    }
    @Injectable()
    class Derived extends Base {
      @Cached({ key: (id: string) => `shared:${id}` })
      override async find(id: string): Promise<string> {
        return `derived-${await super.find(id)}`;
      }
    }
    const module = await Test.createTestingModule({
      imports: [ZigguratModule.forRoot({ layers: [new MemoryAdapter()] })],
      providers: [Derived],
    }).compile();
    expect(await module.get(Derived).find('1')).toBe('derived-row-1');
    expect(await module.get(Derived).find('1')).toBe('derived-row-1');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects ttlMs %s when the class is defined',
    (ttlMs) => {
      expect(() => {
        class Broken {
          @Cached({ key: () => 'k', ttlMs })
          async run(): Promise<number> {
            return 1;
          }
        }
        return Broken;
      }).toThrow(/ttlMs/);
    },
  );
});
