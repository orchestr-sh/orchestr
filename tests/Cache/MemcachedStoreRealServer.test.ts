/**
 * Opt-in Memcached store integration against a real server
 *
 * These tests need the optional memjs peer dependency AND a live memcached.
 * They stay skipped in normal runs; opt in with:
 *
 *   ORCHESTR_MEMCACHED_TEST=1 ORCHESTR_MEMCACHED_SERVERS=127.0.0.1:11211 npm test
 *
 * They exercise the behaviour the fake cannot prove: real ADD/TOUCH/INCR
 * protocol semantics, absolute expirations as the server interprets them,
 * and TTL expiry enforced by memcached itself.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemcachedStore } from '@/Cache/Stores/MemcachedStore';

const memjsModuleName = 'memjs';
const memjsInstalled = await import(memjsModuleName).then(
  () => true,
  () => false
);

const servers = process.env.ORCHESTR_MEMCACHED_SERVERS ?? '127.0.0.1:11211';
const WITH_REAL_MEMCACHED = process.env.ORCHESTR_MEMCACHED_TEST === '1' && memjsInstalled;

describe.skipIf(!WITH_REAL_MEMCACHED)('MemcachedStore against a real server', () => {
  const namespace = `orchestr-mc-test-${Date.now()}:`;
  let store: MemcachedStore;

  beforeAll(async () => {
    store = new MemcachedStore({ servers: servers.split(',') }, namespace);
    await store.flush();
  });

  afterAll(async () => {
    await store.disconnect();
  });

  it('round-trips structured values with a real TTL', async () => {
    expect(await store.put('key', { hello: 'world' }, 60)).toBe(true);
    expect(await store.get('key')).toEqual({ hello: 'world' });

    expect(await store.forget('key')).toBe(true);
    expect(await store.get('key')).toBeNull();
  });

  it('add() is atomic on the server', async () => {
    expect(await store.add('once', 'first', 60)).toBe(true);
    expect(await store.add('once', 'second', 60)).toBe(false);
    expect(await store.get('once')).toBe('first');

    await store.forget('once');
  });

  it('increment() uses server-side counters', async () => {
    await store.put('counter', 5, 60);

    expect(await store.increment('counter')).toBe(6);
    expect(await store.decrement('counter', 2)).toBe(4);

    await store.forget('counter');
  });

  it('expires entries through the server', async () => {
    await store.put('short', 'gone', 1);
    expect(await store.get('short')).toBe('gone');

    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await store.get('short')).toBeNull();
  });

  it('locks acquire and release atomically', async () => {
    const first = store.lock('resource', 10, 'owner-1');
    const second = store.lock('resource', 10, 'owner-2');

    expect(await first.get()).toBe(true);
    expect(await second.get()).toBe(false);
    expect(await second.release()).toBe(false);
    expect(await first.release()).toBe(true);

    expect(await second.get()).toBe(true);
    await second.release();
  });
});
