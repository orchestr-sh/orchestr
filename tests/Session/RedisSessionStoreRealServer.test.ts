/**
 * Opt-in Redis session store integration against a real server
 *
 * These tests need the optional ioredis peer dependency AND a live Redis.
 * They stay skipped in normal runs; opt in with:
 *
 *   ORCHESTR_REDIS_TEST=1 ORCHESTR_REDIS_TEST_URL=redis://127.0.0.1:6379 npm test
 *
 * They exercise the behaviour the fake cannot prove: real SET NX/EX timing,
 * the owner-checked release script running as Lua on the server, TTL expiry
 * through Redis itself, and resume through the shared RedisManager's
 * connection proxy (events, retries, the lot).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LockTimeoutException } from '@/Cache/Locks/LockTimeoutException';
import { RedisManager } from '@/Redis/RedisManager';
import { RedisSessionStore } from '@/Session/Stores/RedisSessionStore';
import { Str } from '@/Support/Str';

const ioredisModuleName = 'ioredis';
const ioredisInstalled = await import(ioredisModuleName).then(
  () => true,
  () => false
);

const url = process.env.ORCHESTR_REDIS_TEST_URL ?? '';
const WITH_REAL_REDIS = process.env.ORCHESTR_REDIS_TEST === '1' && ioredisInstalled && url !== '';

describe.skipIf(!WITH_REAL_REDIS)('RedisSessionStore against a real server', () => {
  const namespace = `orchestr-session-test-${Date.now()}:`;
  const LIFETIME_MINUTES = 2;
  let manager: RedisManager;

  beforeAll(() => {
    manager = new RedisManager({
      default: 'default',
      connections: {
        default: { url, database: 15 },
      },
    });
  });

  afterAll(async () => {
    if (manager) {
      const connection = manager.connection();
      const keys = await connection.keys(`${namespace}*`);

      if (keys.length > 0) {
        await connection.del(...keys);
      }

      await manager.disconnectAll();
    }
  });

  /** A store on the shared manager, blocking on by default for these cases */
  function makeStore(options: { block?: boolean; waitSeconds?: number } = {}, id: string = Str.random(40)) {
    return new RedisSessionStore(
      {
        driver: 'redis',
        lifetime: LIFETIME_MINUTES,
        prefix: namespace,
        redis: () => manager,
        block: options.block ?? true,
        block_lock_seconds: 5,
        block_wait_seconds: options.waitSeconds ?? 5,
        block_retry_ms: 50,
      },
      id
    );
  }

  it('resumes a session through a fresh store on the same ID', async () => {
    const first = makeStore({}, 'a'.repeat(40));
    await first.start();
    first.put('greeting', 'hello');
    first.save();
    await first.whenSaved();

    const followUp = makeStore({}, first.getId());
    await followUp.start();

    expect(followUp.get('greeting')).toBe('hello');
    expect(followUp.token()).toBe(first.token());

    await followUp.whenSaved();
  });

  it('carries the configured lifetime as a real TTL, refreshed on writes', async () => {
    const connection = manager.connection();
    const store = makeStore();
    const key = `${namespace}${store.getId()}`;

    await store.start();
    store.put('greeting', 'hello');
    store.save();
    await store.whenSaved();

    const ttl = await connection.ttl(key);
    expect(ttl).toBeGreaterThan(LIFETIME_MINUTES * 60 - 5);
    expect(ttl).toBeLessThanOrEqual(LIFETIME_MINUTES * 60);

    // A read alone neither creates nor refreshes anything
    const missing = makeStore({}, 'b'.repeat(40));
    await missing.start();
    expect(await connection.exists(`${namespace}${missing.getId()}`)).toBe(0);
    await missing.whenSaved();
  });

  it('serializes concurrent requests and always releases the lock', async () => {
    const id = Str.random(40);
    const lockKey = `${namespace}lock:${id}`;

    const first = makeStore({}, id);
    await first.start();
    expect(await manager.connection().exists(lockKey)).toBe(1);

    const second = makeStore({}, id);
    const startedWhileHeld = Date.now();
    const waiting = second.start();

    // Give the second request a moment to prove it waits behind the lock
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(second.isStarted()).toBe(false);

    first.put('from', 'first');
    first.save();
    await first.whenSaved();
    await waiting;

    expect(second.get('from')).toBe('first');
    expect(Date.now() - startedWhileHeld).toBeLessThan(5000);

    second.put('arrived', 'second');
    second.save();
    await second.whenSaved();

    expect(await manager.connection().exists(lockKey)).toBe(0);

    const resumed = makeStore({ block: false }, id);
    await resumed.start();
    expect(resumed.get('from')).toBe('first');
    expect(resumed.get('arrived')).toBe('second');
  });

  it('times out predictably when the lock stays held', async () => {
    const id = Str.random(40);

    const holder = makeStore({}, id);
    await holder.start();

    const impatient = makeStore({ waitSeconds: 0.5 }, id);
    const startedAt = Date.now();

    await expect(impatient.start()).rejects.toBeInstanceOf(LockTimeoutException);
    expect(Date.now() - startedAt).toBeLessThan(3000);

    // The holder is untouched; releasing the holder frees the session
    const heldOwner = await manager.connection().get(`${namespace}lock:${id}`);
    expect(heldOwner).toMatch(/^[a-zA-Z0-9]{40}$/);

    await holder.whenSaved();
    expect(await manager.connection().exists(`${namespace}lock:${id}`)).toBe(0);
  });

  it('retires the old key on regeneration and keeps the cookie ID contract', async () => {
    const connection = manager.connection();
    const first = makeStore();
    await first.start();
    first.put('greeting', 'hello');
    first.save();
    await first.whenSaved();

    const oldKey = `${namespace}${first.getId()}`;
    const next = makeStore({}, first.getId());
    await next.start();
    next.regenerate();
    next.put('user', 'ada');
    next.save();
    await next.whenSaved();

    expect(await connection.exists(oldKey)).toBe(0);
    expect(next.getCookieValue()).toBe(next.getId());

    const resumed = makeStore({}, next.getId());
    await resumed.start();
    expect(resumed.get('greeting')).toBe('hello');
    expect(resumed.get('user')).toBe('ada');
  });

  it('has nothing to collect: gc reports zero while TTLs do the work', async () => {
    const store = makeStore();
    await store.start();

    expect(store.gc()).toBe(0);
  });
});
