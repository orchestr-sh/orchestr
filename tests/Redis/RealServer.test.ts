/**
 * Opt-in Redis integration against a real server
 *
 * These tests need the optional ioredis peer dependency AND a live Redis.
 * They stay skipped in normal runs; opt in with:
 *
 *   ORCHESTR_REDIS_TEST=1 ORCHESTR_REDIS_TEST_URL=redis://127.0.0.1:6379 npm test
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { RedisManager } from '@/Redis/RedisManager';

const ioredisModuleName = 'ioredis';
const ioredisInstalled = await import(ioredisModuleName).then(
  () => true,
  () => false
);

const url = process.env.ORCHESTR_REDIS_TEST_URL ?? '';
const WITH_REAL_REDIS = process.env.ORCHESTR_REDIS_TEST === '1' && ioredisInstalled && url !== '';

describe.skipIf(!WITH_REAL_REDIS)('RedisManager against a real server', () => {
  const namespace = `orchestr-test-${Date.now()}`;
  let manager: RedisManager;

  beforeAll(() => {
    manager = new RedisManager({
      default: 'default',
      connections: {
        default: { url, prefix: `${namespace}:`, database: 15 },
        cache: { url, prefix: `${namespace}:cache:`, database: 15 },
      },
    });
  });

  afterAll(async () => {
    if (manager) {
      const connection = manager.connection();
      // keyPrefix is applied by the client, so the pattern is relative.
      const keys = await connection.keys('*');

      if (keys.length > 0) {
        await connection.del(...keys);
      }

      await manager.disconnectAll();
    }
  });

  it('round-trips commands through the shared connection', async () => {
    await expect(manager.connection().ping()).resolves.toBe('PONG');

    await manager.connection('cache').set('greeting', 'hello');
    expect(await manager.connection('cache').get('greeting')).toBe('hello');
    expect(await manager.connection('cache').incrby('counter', 2)).toBe(2);
  });

  it('runs pipelines, transactions, and Lua on the real client', async () => {
    const connection = manager.connection();

    const results = await connection.pipeline(async (pipeline: any) => {
      pipeline.set(`${namespace}pipe:a`, '1');
      pipeline.get(`${namespace}pipe:a`);
    });

    expect(results.map((entry: [unknown, unknown]) => entry[1])).toEqual(['OK', '1']);

    const transaction = await connection.transaction(async (multi: any) => {
      multi.set(`${namespace}txn:a`, '2');
      multi.get(`${namespace}txn:a`);
    });

    expect(transaction.map((entry: [unknown, unknown]) => entry[1])).toEqual(['OK', '2']);

    expect(await connection.eval('return ARGV[1]', 0, 'lua-works')).toBe('lua-works');
  });

  it('publishes and receives over a dedicated subscriber', async () => {
    const connection = manager.connection();
    const channel = `${namespace}:news`;

    const received = new Promise<string>((resolve) => {
      setTimeout(() => resolve('timeout'), 5000);
      void connection.subscribe(channel, (_channel: string, message: string) => resolve(message));
    });

    // Give the subscription handshake a moment before publishing.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await connection.publish(channel, 'subscriber-live');

    expect(await received).toBe('subscriber-live');

    await connection.closeSubscribers();
  });
});
