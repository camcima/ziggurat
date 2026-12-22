import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { Cluster } from 'ioredis';
import { CacheManager } from '@ziggurat-cache/core';
import { runAdapterContractTests } from '../../../core/tests/contract/adapter-contract.test.js';
import { RedisAdapter } from '../../src/redis-adapter.js';

// One node of a cluster with at least two masters, e.g. redis://127.0.0.1:7001
const REDIS_CLUSTER_URL = process.env.REDIS_CLUSTER_URL;
if (!REDIS_CLUSTER_URL) {
  throw new Error('REDIS_CLUSTER_URL is not set (see .env.example)');
}

const client = new Cluster([REDIS_CLUSTER_URL]);

beforeAll(async () => {
  expect(await client.ping()).toBe('PONG');
  expect(client.nodes('master').length).toBeGreaterThan(1);
});

afterAll(async () => {
  await client.quit();
});

runAdapterContractTests(
  'RedisAdapter (real Redis Cluster)',
  () => new RedisAdapter({ client, prefix: 'contract:' }),
);

describe('RedisAdapter on a real Redis Cluster', () => {
  const adapter = new RedisAdapter({ client, prefix: 'app:' });
  const other = new RedisAdapter({ client, prefix: 'other:' });
  // Enough keys to land on every node.
  const keys = Array.from({ length: 300 }, (_, i) => `k${String(i)}`);

  beforeEach(async () => {
    await adapter.clear();
    await other.clear();
    await adapter.mset(keys.map((key) => ({ key, value: key, ttlMs: 60_000 })));
  });

  it('reads and lists a batch spread over all nodes', async () => {
    expect((await adapter.mget(keys)).size).toBe(keys.length);
    expect((await adapter.keys()).sort()).toEqual([...keys].sort());
  });

  it('CacheManager.mdel() really deletes', async () => {
    const cache = new CacheManager({ layers: [adapter], strictWrites: 'all' });
    await cache.mdel(keys);
    expect(await adapter.keys()).toEqual([]);
  });

  it('clear() empties the prefix on every node and nothing else', async () => {
    await other.set('kept', 1);
    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
    expect(await other.keys()).toEqual(['kept']);
  });
});
