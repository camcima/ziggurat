import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { Inject, Injectable, Module } from '@nestjs/common';
import { ZigguratModule } from '../../src/ziggurat.module.js';
import { CACHE_MANAGER } from '../../src/constants.js';
import { CacheManager, MemoryAdapter } from '@ziggurat-cache/core';

describe('ZigguratModule', () => {
  describe('CACHE_MANAGER token', () => {
    it('should not collide with the @nestjs/cache-manager token value', () => {
      // ZigguratModule registers globally, so sharing the bare "CACHE_MANAGER"
      // string with @nestjs/cache-manager would let resolution order decide
      // which manager a consumer is injected with.
      expect(CACHE_MANAGER).not.toBe('CACHE_MANAGER');
      expect(CACHE_MANAGER).toBe('ZIGGURAT_CACHE_MANAGER');
    });
  });

  describe('forRoot', () => {
    it('should provide CacheManager via CACHE_MANAGER token', async () => {
      const module = await Test.createTestingModule({
        imports: [
          ZigguratModule.forRoot({
            layers: [new MemoryAdapter()],
          }),
        ],
      }).compile();

      const cacheManager = module.get<CacheManager>(CACHE_MANAGER);
      expect(cacheManager).toBeInstanceOf(CacheManager);
    });

    it('should provide a functional CacheManager', async () => {
      const module = await Test.createTestingModule({
        imports: [
          ZigguratModule.forRoot({
            layers: [new MemoryAdapter()],
          }),
        ],
      }).compile();

      const cacheManager = module.get<CacheManager>(CACHE_MANAGER);
      await cacheManager.set('test', 'value');
      const result = await cacheManager.get<string>('test');
      expect(result!.value).toBe('value');
    });
  });

  describe('forRoot metadata', () => {
    // Nest serializes dynamic-module metadata to build module tokens (Nest
    // 10's default, and JSON.stringify under Devtools' snapshot: true). The
    // live manager, and the client handles inside its adapters, must not be
    // reachable from it.
    it('keeps the CacheManager and its adapters out of the metadata', () => {
      const adapter = new MemoryAdapter();
      const client: Record<string, unknown> = { password: 'secret' };
      client.self = client;
      Object.assign(adapter, { client });
      const dynamicModule = ZigguratModule.forRoot({ layers: [adapter] });
      const serialized = JSON.stringify(dynamicModule);
      expect(serialized).not.toContain('secret');
    });
  });

  describe('application shutdown', () => {
    it('disposes the cache layers registered with forRoot', async () => {
      const adapter = new MemoryAdapter();
      const disposed = vi.spyOn(adapter, 'dispose');
      const module = await Test.createTestingModule({
        imports: [ZigguratModule.forRoot({ layers: [adapter] })],
      }).compile();
      expect(disposed).not.toHaveBeenCalled();
      await module.close();
      expect(disposed).toHaveBeenCalledOnce();
    });

    it('disposes the cache layers registered with forRootAsync', async () => {
      const adapter = new MemoryAdapter();
      const disposed = vi.spyOn(adapter, 'dispose');
      const module = await Test.createTestingModule({
        imports: [
          ZigguratModule.forRootAsync({
            useFactory: () => ({ layers: [adapter] }),
          }),
        ],
      }).compile();
      await module.close();
      expect(disposed).toHaveBeenCalledOnce();
    });
  });

  describe('forRootAsync', () => {
    it('should provide CacheManager via async factory', async () => {
      const module = await Test.createTestingModule({
        imports: [
          ZigguratModule.forRootAsync({
            useFactory: () => ({
              layers: [new MemoryAdapter()],
            }),
          }),
        ],
      }).compile();

      const cacheManager = module.get<CacheManager>(CACHE_MANAGER);
      expect(cacheManager).toBeInstanceOf(CacheManager);
    });

    it('should support factory injection', async () => {
      const CONFIG_TOKEN = 'CONFIG_VALUE';

      @Module({
        providers: [{ provide: CONFIG_TOKEN, useValue: 500 }],
        exports: [CONFIG_TOKEN],
      })
      class ConfigModule {}

      const module = await Test.createTestingModule({
        imports: [
          ZigguratModule.forRootAsync({
            imports: [ConfigModule],
            useFactory: (defaultTtlMs: number) => ({
              layers: [new MemoryAdapter({ defaultTtlMs })],
            }),
            inject: [CONFIG_TOKEN],
          }),
        ],
      }).compile();

      const cacheManager = module.get<CacheManager>(CACHE_MANAGER);
      expect(cacheManager).toBeInstanceOf(CacheManager);
    });
  });

  describe('CacheManager injectable in services', () => {
    it('should be injectable into a service via @Inject(CACHE_MANAGER)', async () => {
      @Injectable()
      class TestService {
        constructor(
          @Inject(CACHE_MANAGER)
          public readonly cache: CacheManager,
        ) {}
      }

      const module = await Test.createTestingModule({
        imports: [
          ZigguratModule.forRoot({
            layers: [new MemoryAdapter()],
          }),
        ],
        providers: [TestService],
      }).compile();

      const service = module.get(TestService);
      expect(service.cache).toBeInstanceOf(CacheManager);
    });
  });
});
