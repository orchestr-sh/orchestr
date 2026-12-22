/**
 * RedisSessionStore against a fake Redis client
 *
 * Proves the acceptance criteria without a Redis server: a stored session
 * resumes through a fresh store on the same cookie ID; the payload carries the
 * configured lifetime as its TTL and slides forward on every write while a
 * read alone creates no key and extends nothing; payload and lock keys live
 * under the configured prefix; blocking locks serialize concurrent requests,
 * time out predictably, and are released on every success and error path;
 * destroy/regenerate retire keys correctly; flash aging, the full Store
 * contract and the cookie value keep working; and an unreachable Redis
 * surfaces as a clear error without losing the cookie contract.
 *
 * The real-Redis counterpart lives in RedisSessionStoreRealServer.test.ts
 * (opt-in via environment configuration).
 */

import { cookieValue, handle } from '@tests/Session/support';
import { FakeRedisClient } from '@tests/Session/support/FakeRedisClient';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisSessionStoreConfig } from '@/Session/Stores/RedisSessionStore';
import { LockTimeoutException } from '@/Cache/Locks/LockTimeoutException';
import { SessionGarbageCollectCommand } from '@/Console/Commands/SessionGarbageCollectCommand';
import { Application } from '@/Foundation/Application';
import { Kernel } from '@/Foundation/Http/Kernel';
import { Router } from '@/Routing/Router';
import { makeStartSession } from '@/Session/Middleware/StartSession';
import { SessionManager } from '@/Session/SessionManager';
import { SessionServiceProvider } from '@/Session/SessionServiceProvider';
import { RedisSessionStore } from '@/Session/Stores/RedisSessionStore';

const LIFETIME = 120;
const ID = 'a'.repeat(40);

let fake: FakeRedisClient;

/** Options every store in the suite is built with; seams keep Redis off the test path */
function baseConfig(overrides: Partial<RedisSessionStoreConfig> = {}): RedisSessionStoreConfig {
  return { driver: 'redis', lifetime: LIFETIME, client: fake, ...overrides };
}

/** A store carrying the given session ID */
function makeStore(overrides: Partial<RedisSessionStoreConfig> = {}, id: string = ID): RedisSessionStore {
  return new RedisSessionStore(baseConfig(overrides), id);
}

/** Start, write one attribute, persist, and drain - what a request does */
async function persist(overrides: Partial<RedisSessionStoreConfig> = {}, id: string = ID): Promise<RedisSessionStore> {
  const store = makeStore(overrides, id);
  await store.start();
  store.put('greeting', 'hello');
  store.save();
  await store.whenSaved();

  return store;
}

beforeEach(() => {
  fake = new FakeRedisClient();
});

describe('RedisSessionStore', () => {
  describe('persistence', () => {
    it('resumes a stored session through a fresh store with the same ID', async () => {
      const first = await persist();

      const followUp = makeStore({}, first.getId());
      await followUp.start();

      expect(followUp.getId()).toBe(ID);
      expect(followUp.get('greeting')).toBe('hello');
      expect(followUp.token()).toBe(first.token());
    });

    it('stores the framework-encoded payload under the prefixed key', async () => {
      await persist();

      const raw = fake.peek(`orchestr_session_${ID}`);
      expect(raw).not.toBeNull();
      expect(JSON.parse(Buffer.from(raw!, 'base64').toString('utf-8'))).toMatchObject({ greeting: 'hello' });
    });

    it('reads a missing session as empty without creating a key', async () => {
      const store = makeStore();
      await store.start();

      expect(store.all()).toMatchObject({ _token: expect.any(String) });
      expect(fake.strings.has(`orchestr_session_${ID}`)).toBe(false);
      expect(fake.calls.some((call) => call.command === 'set' && call.args[0] === `orchestr_session_${ID}`)).toBe(
        false
      );
    });

    it('keeps the session ID as the cookie value', async () => {
      const store = makeStore();
      await store.start();
      store.put('greeting', 'hello');

      expect(store.getCookieValue()).toBe(ID);
    });

    it('survives a save on a session nobody stored yet', async () => {
      const store = makeStore();
      await store.start();
      store.put('fresh', true);
      store.save();
      await store.whenSaved();

      const next = makeStore();
      await next.start();
      expect(next.get('fresh')).toBe(true);
    });
  });

  describe('TTL and sliding expiry', () => {
    it('writes the payload with a TTL equal to the configured lifetime', async () => {
      await persist();

      const set = fake.calls.find((call) => call.command === 'set' && call.args[0] === `orchestr_session_${ID}`);
      expect(set?.args).toContain('EX');
      expect(set?.args[set!.args.indexOf('EX') + 1]).toBe(LIFETIME * 60);
      expect(fake.remaining(`orchestr_session_${ID}`)).toBeLessThanOrEqual(LIFETIME * 60);
      expect(fake.remaining(`orchestr_session_${ID}`)).toBeGreaterThan(LIFETIME * 60 - 5);
    });

    it('refreshes the TTL on every write (sliding expiry)', async () => {
      const first = await persist();

      fake.advance(600);

      const second = makeStore({}, first.getId());
      await second.start();
      second.put('greeting', 'still here');
      second.save();
      await second.whenSaved();

      expect(fake.remaining(`orchestr_session_${ID}`)).toBeGreaterThan(LIFETIME * 60 - 5);
      expect(second.get('greeting')).toBe('still here');
    });

    it('leaves the TTL untouched when a request only reads', async () => {
      await persist();

      const before = fake.remaining(`orchestr_session_${ID}`);
      const setsBefore = fake.calls.filter((call) => call.command === 'set').length;

      fake.advance(120);
      const reader = makeStore();
      await reader.start();
      expect(reader.get('greeting')).toBe('hello');

      // Same key, less time left: no set, and the expiry was not pushed out
      expect(fake.calls.filter((call) => call.command === 'set').length).toBe(setsBefore);
      const after = fake.remaining(`orchestr_session_${ID}`);
      expect(after).toBeLessThanOrEqual(before - 120);
      expect(after).toBeGreaterThanOrEqual(before - 121);
    });

    it('reads an expired key as a missing session', async () => {
      await persist();
      fake.advance(LIFETIME * 60 + 1);

      const store = makeStore();
      await store.start();

      expect(store.get('greeting')).toBeUndefined();
      expect(fake.strings.has(`orchestr_session_${ID}`)).toBe(false);
    });

    it('stores forever when the lifetime is zero', async () => {
      const store = makeStore({ lifetime: 0 });
      await store.start();
      store.put('greeting', 'hello');
      store.save();
      await store.whenSaved();

      expect(fake.remaining(`orchestr_session_${ID}`)).toBe(-1);
    });
  });

  describe('key prefix', () => {
    it('stores payload and lock keys under the configured prefix', async () => {
      const store = makeStore({ prefix: 'web_sess:', block: true });
      await store.start();

      expect(fake.strings.has('web_sess:lock:' + ID)).toBe(true);

      store.save();
      await store.whenSaved();
      expect(fake.strings.has('web_sess:' + ID)).toBe(true);
    });

    it('defaults to a session keyspace that cannot collide with cache or queue', async () => {
      await persist();

      for (const key of fake.strings.keys()) {
        expect(key.startsWith('orchestr_session_')).toBe(true);
        expect(key.startsWith('orchestr_cache_')).toBe(false);
        expect(key.startsWith('queues:')).toBe(false);
      }
    });
  });

  describe('blocking locks', () => {
    it('acquires the lock before reading and releases it when the write lands', async () => {
      const store = makeStore({ block: true });
      await store.start();

      const lockKey = `orchestr_session_lock:${ID}`;
      expect(fake.peek(lockKey)).toMatch(/^[a-zA-Z0-9]{40}$/);

      store.put('greeting', 'hello');
      store.save();
      await store.whenSaved();

      expect(fake.strings.has(lockKey)).toBe(false);
    });

    it('never issues lock commands when blocking is off', async () => {
      const store = makeStore();
      await store.start();
      store.save();
      await store.whenSaved();

      expect(fake.calls.some((call) => call.command === 'eval')).toBe(false);
      expect(fake.calls.some((call) => call.command === 'set' && String(call.args[0]).includes('lock:'))).toBe(false);
    });

    it('gives the lock the configured bounded lifetime', async () => {
      const store = makeStore({ block: true, block_lock_seconds: 7 });
      await store.start();

      expect(fake.remaining(`orchestr_session_lock:${ID}`)).toBe(7);

      await store.whenSaved();
    });

    it('serializes concurrent requests on the same session ID', async () => {
      const options = { block: true, block_retry_ms: 10, block_wait_seconds: 5 };

      const first = makeStore(options);
      await first.start();
      first.put('from', 'first');

      let secondLoaded: string | undefined;
      const second = makeStore(options);
      const waiting = second.start().then(() => {
        secondLoaded = second.get('from');
        second.put('arrived', 'second');
        second.save();
      });

      // The waiting request cannot have read the payload while the first still holds the lock
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(secondLoaded).toBeUndefined();
      expect(fake.strings.has(`orchestr_session_lock:${ID}`)).toBe(true);

      first.save();
      await first.whenSaved();
      await waiting;
      await second.whenSaved();

      // B read the session after A wrote it: the write landed, not clobbered
      expect(secondLoaded).toBe('first');

      const resumed = makeStore();
      await resumed.start();
      expect(resumed.get('from')).toBe('first');
      expect(resumed.get('arrived')).toBe('second');

      // Command order on the shared keyspace: A's SET precedes B's GET
      const payloadKey = `orchestr_session_${ID}`;
      const firstSet = fake.calls.findIndex((call) => call.command === 'set' && call.args[0] === payloadKey);
      let gets = 0;
      const secondGet = fake.calls.findIndex((call) => {
        if (call.command === 'get' && call.args[0] === payloadKey) {
          gets++;

          return gets === 2;
        }

        return false;
      });
      expect(firstSet).toBeGreaterThanOrEqual(0);
      expect(secondGet).toBeGreaterThan(firstSet);
    });

    it('times out predictably when the lock stays held', async () => {
      fake.holdLock(`orchestr_session_lock:${ID}`, 'other-holder', 10);

      const store = makeStore({ block: true, block_wait_seconds: 0.25, block_retry_ms: 10 });
      const startedAt = Date.now();

      await expect(store.start()).rejects.toBeInstanceOf(LockTimeoutException);
      const elapsed = Date.now() - startedAt;

      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(3000);

      // It gave up without reading, and without touching the holder's lock
      expect(fake.calls.some((call) => call.command === 'get')).toBe(false);
      expect(fake.peek(`orchestr_session_lock:${ID}`)).toBe('other-holder');

      await store.whenSaved();
    });

    it('releases the lock when the read fails', async () => {
      const store = makeStore({ block: true, block_retry_ms: 10 });

      fake.failNextWith(new Error('Connection is closed.'), 'get');
      await expect(store.start()).rejects.toThrow(/Connection is closed/);

      expect(fake.strings.has(`orchestr_session_lock:${ID}`)).toBe(false);
    });

    it('releases the lock when the write fails', async () => {
      const store = makeStore({ block: true, block_retry_ms: 10 });
      await store.start();

      store.put('greeting', 'hello');
      store.save();
      fake.failNextWith(new Error('Connection is closed.'), 'set');

      await expect(store.whenSaved()).rejects.toThrow(/Connection is closed/);
      expect(fake.strings.has(`orchestr_session_lock:${ID}`)).toBe(false);
    });

    it('still finishes the request when Redis cannot hear the release', async () => {
      const store = makeStore({ block: true, block_retry_ms: 10 });
      await store.start();
      store.save();

      fake.failNextWith(new Error('Connection is closed.'), 'eval');
      await expect(store.whenSaved()).resolves.toBeUndefined();

      // The lock stays only until its TTL expires it
      expect(fake.remaining(`orchestr_session_lock:${ID}`)).toBeGreaterThan(0);
      fake.advance(LIFETIME);
      expect(fake.peek(`orchestr_session_lock:${ID}`)).toBeNull();
    });

    it('never releases a lock another request took over', async () => {
      const store = makeStore({ block: true, block_retry_ms: 10 });
      await store.start();

      // Simulate this store's lock expiring and a later request claiming it
      fake.holdLock(`orchestr_session_lock:${ID}`, 'later-holder', 10);

      await store.whenSaved();

      expect(fake.peek(`orchestr_session_lock:${ID}`)).toBe('later-holder');
    });
  });

  describe('lifecycle', () => {
    it('ages flash data across requests', async () => {
      const first = makeStore();
      await first.start();
      first.flash('status', 'Created');
      first.save();
      await first.whenSaved();

      const second = makeStore();
      await second.start();
      expect(second.get('status')).toBe('Created');
      second.save();
      await second.whenSaved();

      const third = makeStore();
      await third.start();
      expect(third.get('status')).toBeUndefined();
    });

    it('regenerates onto a fresh ID and retires the old key', async () => {
      const first = await persist();
      const oldToken = first.token();

      const next = makeStore({}, first.getId());
      await next.start();
      next.regenerate();
      next.put('user', 'ada');
      next.save();
      await next.whenSaved();

      expect(next.getId()).not.toBe(ID);
      expect(fake.strings.has(`orchestr_session_${ID}`)).toBe(false);
      expect(fake.strings.has(`orchestr_session_${next.getId()}`)).toBe(true);

      const resumed = makeStore({}, next.getId());
      await resumed.start();
      expect(resumed.get('greeting')).toBe('hello');
      expect(resumed.get('user')).toBe('ada');
      expect(resumed.token()).not.toBe(oldToken);
      expect(resumed.getCookieValue()).toBe(next.getId());
    });

    it('invalidate discards data, ID and storage', async () => {
      const first = await persist();

      const next = makeStore({}, first.getId());
      await next.start();
      next.invalidate();
      next.save();
      await next.whenSaved();

      expect(fake.strings.has(`orchestr_session_${ID}`)).toBe(false);
      expect(next.get('greeting')).toBeUndefined();
      expect(next.token()).not.toBe(first.token());

      const resumed = makeStore({}, next.getId());
      await resumed.start();
      expect(resumed.get('greeting')).toBeUndefined();
    });

    it('forget removes an attribute from the persisted payload', async () => {
      const first = await persist();

      const next = makeStore({}, first.getId());
      await next.start();
      next.forget('greeting');
      next.save();
      await next.whenSaved();

      const resumed = makeStore({}, first.getId());
      await resumed.start();
      expect(resumed.get('greeting')).toBeUndefined();
    });

    it('all() exposes the full payload and dot access keeps working', async () => {
      const store = makeStore();
      await store.start();
      store.put('user.name', 'ada');
      store.save();
      await store.whenSaved();

      const resumed = makeStore();
      await resumed.start();

      expect(resumed.get('user.name')).toBe('ada');
      expect(resumed.all()['user']).toEqual({ name: 'ada' });
    });
  });

  describe('garbage collection', () => {
    it('gc reports zero pruned sessions and issues no commands', async () => {
      await persist();
      const callsBefore = fake.calls.length;

      const store = makeStore();
      expect(store.gc()).toBe(0);
      expect(await store.gc(LIFETIME * 60)).toBe(0);

      expect(fake.calls.length).toBe(callsBefore);
    });

    it('runs through the store the manager builds', async () => {
      const manager = new SessionManager({
        driver: 'redis',
        lifetime: LIFETIME,
        stores: { redis: { driver: 'redis', client: fake } },
      });

      const store = manager.store();
      expect(typeof store.gc).toBe('function');
      expect(await store.gc!(LIFETIME * 60)).toBe(0);
    });

    it('stays compatible with session:garbage-collect', async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      const logSpy = vi
        .spyOn(console, 'log')
        .mockImplementation((message?: unknown) => void logs.push(String(message)));
      const errorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation((message?: unknown) => void errors.push(String(message)));

      try {
        const app = new Application('/test');
        app.instance(
          'session',
          new SessionManager({
            driver: 'redis',
            lifetime: LIFETIME,
            stores: { redis: { driver: 'redis', client: fake } },
          })
        );
        await persist();

        await new SessionGarbageCollectCommand(app).handle([], {});

        expect(errors.join('\n')).toBe('');
        expect(logs.join('\n')).toContain('Pruned 0 expired session(s)');
        // Redis's own TTL keeps the session; the collector left it alone
        expect(fake.strings.has(`orchestr_session_${ID}`)).toBe(true);
      } finally {
        logSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe('shared serialization', () => {
    it('seals payloads through the application encrypter when encrypt is on', async () => {
      const encrypter = {
        encryptString: (value: string) => `sealed:${Buffer.from(value, 'utf-8').toString('base64')}`,
        decryptString: (payload: string) => Buffer.from(payload.slice('sealed:'.length), 'base64').toString('utf-8'),
      };

      const store = makeStore({ encrypt: true, encrypter: () => encrypter as never });
      await store.start();
      store.put('secret', 'do not store in the clear');
      store.save();
      await store.whenSaved();

      const raw = fake.peek(`orchestr_session_${ID}`)!;
      expect(raw.startsWith(Buffer.from('{"secret"').toString('base64'))).toBe(false);

      const resumed = makeStore({ encrypt: true, encrypter: () => encrypter as never });
      await resumed.start();
      expect(resumed.get('secret')).toBe('do not store in the clear');
    });

    it('reads a corrupt payload as a missing session', async () => {
      const store = await persist();

      fake.strings.set(`orchestr_session_${ID}`, { value: 'not-a-base64-payload-$$$', expireAt: null });

      const next = makeStore({}, store.getId());
      await next.start();

      expect(next.get('greeting')).toBeUndefined();
      expect(next.token()).toMatch(/^[a-zA-Z0-9]{40}$/);
    });

    it('surfaces a seal failure through whenSaved() instead of breaking the response', async () => {
      const store = makeStore({ encrypt: true, encrypter: () => null }, ID);
      await store.start();
      store.put('greeting', 'hello');

      expect(() => store.save()).not.toThrow();
      await expect(store.whenSaved()).rejects.toThrow(/encryption key/);
    });
  });

  describe('failure handling', () => {
    it('surfaces a clear error when no Redis source is configured', async () => {
      const store = new RedisSessionStore({ driver: 'redis', lifetime: LIFETIME }, ID);

      await expect(store.start()).rejects.toThrow(/needs a Redis connection/);

      // The cookie contract survives the outage: the ID is still the cookie value
      expect(store.getCookieValue()).toBe(ID);
    });

    it('surfaces connection errors without hanging the lifecycle', async () => {
      const store = makeStore();

      fake.failNextWith(new Error('Connection is closed.'), 'get');
      await expect(store.start()).rejects.toThrow(/Connection is closed/);
    });

    it('reports write failures through whenSaved and clears them afterwards', async () => {
      const store = makeStore();
      await store.start();

      store.put('greeting', 'hello');
      store.save();
      fake.failNextWith(new Error('Connection is closed.'), 'set');
      await expect(store.whenSaved()).rejects.toThrow(/Connection is closed/);

      // The next drain sees a clean queue
      await expect(store.whenSaved()).resolves.toBeUndefined();
    });
  });

  describe('through the SessionManager', () => {
    it('registers redis as a built-in driver', async () => {
      const manager = new SessionManager({
        driver: 'redis',
        lifetime: LIFETIME,
        stores: { redis: { driver: 'redis', client: fake } },
      });

      const store = manager.store();
      expect(store).toBeInstanceOf(RedisSessionStore);
      expect(manager.getDefaultDriver()).toBe('redis');
    });

    it('resumes the cookie ID through the manager', async () => {
      const manager = new SessionManager({
        driver: 'redis',
        lifetime: LIFETIME,
        stores: { redis: { driver: 'redis', client: fake } },
      });

      const first = manager.store();
      await first.start();
      first.put('greeting', 'hello');
      first.save();
      await first.whenSaved();

      const followUp = manager.store(undefined, first.getId());
      await followUp.start();

      expect(followUp.getId()).toBe(first.getId());
      expect(followUp.get('greeting')).toBe('hello');
    });

    it('hands the configured connection and prefix to the shared manager', async () => {
      const asked: Array<string | undefined> = [];
      const resolver = {
        connection(name?: string) {
          asked.push(name);

          return fake;
        },
      };

      const manager = new SessionManager({
        driver: 'redis',
        connection: 'sessions',
        prefix: 'web_sess:',
        lifetime: LIFETIME,
        stores: { redis: { driver: 'redis', redis: () => resolver } },
      });

      const store = manager.store(undefined, ID);
      await store.start();
      store.put('greeting', 'hello');
      store.save();
      await store.whenSaved();

      expect(asked[0]).toBe('sessions');
      expect(fake.strings.has(`web_sess:${ID}`)).toBe(true);
      expect(fake.strings.has(`orchestr_session_${ID}`)).toBe(false);
    });

    it('reaches Redis through the container the service provider wired', async () => {
      const app = new Application('/test');
      app.instance('config', {
        get: (key: string) => (key === 'session' ? { driver: 'redis', lifetime: LIFETIME } : undefined),
      } as never);
      app.register(SessionServiceProvider);
      await app.boot();

      app.instance('redis', { connection: () => fake } as never);

      const manager = app.make<SessionManager>('session');
      const first = manager.store();
      expect(first).toBeInstanceOf(RedisSessionStore);

      await first.start();
      first.put('greeting', 'hello');
      first.save();
      await first.whenSaved();

      const followUp = manager.store(undefined, first.getId());
      await followUp.start();

      expect(followUp.get('greeting')).toBe('hello');
    });
  });

  describe('through the StartSession middleware', () => {
    let kernel: Kernel;

    beforeEach(() => {
      const manager = new SessionManager({
        driver: 'redis',
        lifetime: LIFETIME,
        stores: { redis: { driver: 'redis', client: fake } },
      });

      const app = new Application('/test');
      const router = new Router(app);
      app.singleton('router', () => router);
      app.instance('session', manager);

      kernel = new Kernel(app);
      kernel.use(makeStartSession(manager));

      router.get('/write', (req: any) => {
        req.session().put('greeting', 'hello');
        req.session().flash('status', 'Created');

        return 'written';
      });
      router.get('/read', (req: any) => ({
        greeting: req.session().get('greeting') ?? null,
        status: req.session().get('status') ?? null,
      }));
      router.post('/login', (req: any) => {
        req.session().regenerate();
        req.session().put('user', 'ada');

        return 'ok';
      });
    });

    it('carries a session across requests and ages its flash data', async () => {
      const first = await handle(kernel, 'GET', '/write');
      const sid = cookieValue(first.cookies, 'orchestr_session')!;

      expect(sid).toMatch(/^[a-zA-Z0-9]{40}$/);
      expect(fake.strings.has(`orchestr_session_${sid}`)).toBe(true);

      const cookie = { headers: { cookie: `orchestr_session=${sid}` } };

      const second = await handle(kernel, 'GET', '/read', cookie);
      expect(JSON.parse(second.body)).toEqual({ greeting: 'hello', status: 'Created' });

      const third = await handle(kernel, 'GET', '/read', cookie);
      expect(JSON.parse(third.body)).toEqual({ greeting: 'hello', status: null });
    });

    it('regenerates the ID on login and retires the pre-login key', async () => {
      const guest = await handle(kernel, 'GET', '/write');
      const guestSid = cookieValue(guest.cookies, 'orchestr_session')!;

      const login = await handle(kernel, 'POST', '/login', { headers: { cookie: `orchestr_session=${guestSid}` } });
      const newSid = cookieValue(login.cookies, 'orchestr_session')!;

      expect(newSid).not.toBe(guestSid);
      expect(fake.strings.has(`orchestr_session_${guestSid}`)).toBe(false);
      expect(fake.strings.has(`orchestr_session_${newSid}`)).toBe(true);

      const authenticated = await handle(kernel, 'GET', '/read', { headers: { cookie: `orchestr_session=${newSid}` } });
      expect(JSON.parse(authenticated.body)).toEqual({ greeting: 'hello', status: null });

      const stale = await handle(kernel, 'GET', '/read', { headers: { cookie: `orchestr_session=${guestSid}` } });
      expect(JSON.parse(stale.body)).toEqual({ greeting: null, status: null });
    });

    it('slides the TTL forward with each request', async () => {
      const first = await handle(kernel, 'GET', '/write');
      const sid = cookieValue(first.cookies, 'orchestr_session')!;
      const ttlAfterFirst = fake.remaining(`orchestr_session_${sid}`);

      fake.advance(300);

      const cookie = { headers: { cookie: `orchestr_session=${sid}` } };
      await handle(kernel, 'GET', '/read', cookie);

      expect(fake.remaining(`orchestr_session_${sid}`)).toBeGreaterThan(ttlAfterFirst - 300);
      expect(fake.remaining(`orchestr_session_${sid}`)).toBeLessThanOrEqual(LIFETIME * 60);
    });
  });
});
