/**
 * MemcachedStore contract tests
 *
 * Exercises the shared cache Store contract plus the Memcached-specific
 * extras (absolute expiration normalization, result-code error mapping,
 * atomic add-based locks, invalid-key digesting, persistent client pools)
 * against an in-memory memcached double, so the optional memjs dependency
 * and a live server are not required.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { CacheConnectionException } from '@/Cache/CacheConnectionException';
import { MissingMemcachedDependencyException } from '@/Cache/MissingMemcachedDependencyException';
import { Repository } from '@/Cache/Repository';
import {
  MemcachedStore,
  wrapMemjsClient,
  resetMemcachedClientPool,
  MEMCACHED_MESSAGES,
  MEMCACHED_RES_FAILURE,
  MEMCACHED_RES_NOTFOUND,
  MEMCACHED_RES_NOTSTORED,
  MEMCACHED_RES_SUCCESS,
} from '@/Cache/Stores/MemcachedStore';
import { FakeMemcachedClient } from './support/FakeMemcachedClient';
import { runStoreContract } from './support/storeContract';

let client: FakeMemcachedClient;

function makeStore(): MemcachedStore {
  return new MemcachedStore({ client }, 'cache_');
}

beforeEach(() => {
  client = new FakeMemcachedClient();
});

runStoreContract('MemcachedStore', () => makeStore(), { touch: true, lockProvider: true });

/**
 * Whether the optional memjs peer dependency is installed. The lazy-connect
 * error path only exists when it is not, and installing it would mean
 * opening real connections - something a unit suite must not do.
 * Non-literal specifier mirrors the driver's own lazy import.
 */
const memjsModuleName = 'memjs';
const memjsInstalled = await import(memjsModuleName).then(
  () => true,
  () => false
);

describe('MemcachedStore specifics', () => {
  let store: MemcachedStore;

  beforeEach(() => {
    store = makeStore();
  });

  it('stores JSON payloads under the prefixed key', async () => {
    await store.put('greeting', { hello: 'world' }, 60);

    expect(client.rawValueOf('cache_greeting')).toBe(JSON.stringify({ hello: 'world' }));
  });

  it('normalizes positive TTLs to absolute UNIX expirations', async () => {
    const now = Math.floor(Date.now() / 1000);

    await store.put('short', 'value', 60);
    await store.put('long', 'value', 40 * 24 * 60 * 60);

    // Both horizons travel as timestamps (above the 30-day threshold), so
    // the server can never misread them as relative seconds.
    expect(client.expireAtOf('cache_short')).toBe(now + 60);
    expect(client.expireAtOf('cache_long')).toBe(now + 40 * 24 * 60 * 60);
  });

  it('forever() stores with the protocol expiration 0', async () => {
    await store.forever('key', 'permanent');

    expect(client.expireAtOf('cache_key')).toBeNull();
  });

  it('reads back values written raw (e.g. lock owners) without failing', async () => {
    await client.set('cache_raw', 'plain-text-not-json', 0);

    expect(await store.get('raw')).toBe('plain-text-not-json');
  });

  it('add() is a single atomic command', async () => {
    expect(await store.add('key', 'first', 60)).toBe(true);
    expect(await store.add('key', 'second', 60)).toBe(false);
    expect(await store.get('key')).toBe('first');

    const addCall = client.calls.find((call) => call.command === 'add');
    expect(addCall?.args[0]).toBe('cache_key');
  });

  it('put() reports a rejected store condition as false, not an exception', async () => {
    client.results.set = [{ value: false, code: MEMCACHED_RES_NOTSTORED, message: MEMCACHED_MESSAGES.NOT_STORED }];

    expect(await store.put('key', 'value', 60)).toBe(false);
  });

  it('an unexpected server result throws instead of masquerading as a miss', async () => {
    client.results.get = [{ value: null, code: 10, message: 'SERVER_ERROR' }];

    await expect(store.get('key')).rejects.toThrow(CacheConnectionException);
  });

  it('surfaces transport failures as cache exceptions without swallowing them', async () => {
    const failure = new Error('Connection refused');
    client.rejections.get = [failure];
    client.rejections.set = [failure];

    await expect(store.get('key')).rejects.toThrow(CacheConnectionException);
    await expect(store.put('key', 'value', 60)).rejects.toThrow(CacheConnectionException);

    // The original error stays reachable for callers (and logs).
    client.rejections.del = [failure];
    await expect(store.forget('key')).rejects.toThrow(/Connection refused/);
  });

  it('increment() creates counters as bare numeric payloads', async () => {
    expect(await store.increment('counter', 3)).toBe(3);
    expect(client.rawValueOf('cache_counter')).toBe('3');

    // A bare payload keeps subsequent server-side increments working.
    expect(await store.increment('counter', 2)).toBe(5);
  });

  it('increment() on a non-numeric payload forgets the key and reports false', async () => {
    await store.put('text', 'not-a-number', 3600);

    expect(await store.increment('text')).toBe(false);
    expect(await store.get('text')).toBeNull();
  });

  it('decrement() on a missing key seeds the unsigned counter at zero', async () => {
    expect(await store.decrement('counter', 4)).toBe(0);
    expect(client.rawValueOf('cache_counter')).toBe('0');
  });

  it('digests keys memcached cannot store verbatim', async () => {
    await store.put('has space', 'value', 60);
    await store.put('x'.repeat(300), 'long', 60);

    const keys = Array.from(client.strings.keys());

    expect(keys).not.toContain('cache_has space');
    expect(keys.every((key) => key.length <= 250)).toBe(true);

    expect(await store.get('has space')).toBe('value');
    expect(await store.get('x'.repeat(300))).toBe('long');
  });

  it('flush() clears the whole instance (Laravel flush_all parity)', async () => {
    await store.put('mine', 'yes', 3600);
    await client.set('someone-elses', 'gone too', 0);

    expect(await store.flush()).toBe(true);
    expect(client.strings.size).toBe(0);
  });

  it('stores lock owners raw under the prefixed key', async () => {
    await store.lock('job', 30, 'owner-1').get();

    const addCall = client.calls.find((call) => call.command === 'add');
    expect(addCall?.args).toEqual(['cache_job', 'owner-1', Math.floor(Date.now() / 1000) + 30]);
  });

  it('repository.lock() uses the atomic add-based MemcachedLock', async () => {
    const repository = new Repository(store);
    const lock = repository.lock('resource', 10);

    expect(await lock.get()).toBe(true);
    expect(client.calls.some((call) => call.command === 'add')).toBe(true);

    const other = new Repository(store).lock('resource', 10);
    expect(await other.get()).toBe(false);

    expect(await lock.release()).toBe(true);
  });

  it('supports tagged caches through the repository', async () => {
    const repository = new Repository(store);
    const tagged = repository.tags(['people', 'artists']);

    expect(await tagged.put('John', { name: 'John' }, 3600)).toBe(true);
    expect(await tagged.get('John')).toEqual({ name: 'John' });
    expect(await repository.get('John')).toBeNull();

    await tagged.flush();
    expect(await tagged.get('John')).toBeNull();
  });

  it('injects alternative clients through clientFactory', async () => {
    const built = new FakeMemcachedClient();
    const factoryStore = new MemcachedStore({ clientFactory: () => built }, 'app_');

    await factoryStore.put('key', 'value', 60);

    expect(built.rawValueOf('app_key')).toBe(JSON.stringify('value'));
  });

  it('pools one client per persistentId across stores', async () => {
    resetMemcachedClientPool();

    let built = 0;
    const shared = new FakeMemcachedClient();
    const config = { persistentId: 'cache-pool', clientFactory: () => (built++, shared) };

    const first = new MemcachedStore(config, 'app_');
    const second = new MemcachedStore(config, 'app_');

    await first.put('key', 'value', 60);
    expect(await second.get('key')).toBe('value');
    expect(built).toBe(1);

    // Persistent clients survive the store that first built them.
    await first.disconnect();
    expect(shared.closed).toBe(false);
    expect(await second.get('key')).toBe('value');

    resetMemcachedClientPool();
  });

  it('leaves injected clients open on disconnect and closes store-built ones', async () => {
    await store.put('key', 'value', 60);
    await store.disconnect();

    expect(client.closed).toBe(false);

    const built = new FakeMemcachedClient();
    const owned = new MemcachedStore({ clientFactory: () => built }, 'app_');
    await owned.put('key', 'value', 60);
    await owned.disconnect();

    expect(built.closed).toBe(true);
  });

  it.skipIf(memjsInstalled)('reports a helpful error when memjs is not installed', async () => {
    const lazyStore = new MemcachedStore({ servers: ['127.0.0.1:11211'] }, 'cache_');

    await expect(lazyStore.get('key')).rejects.toThrow(MissingMemcachedDependencyException);
    await expect(lazyStore.get('key')).rejects.toThrow(/npm install memjs/);
  });

  it('maps memjs-shaped clients onto result codes', async () => {
    const memjs = {
      get: async (key: string) => (key === 'missing' ? { value: null } : { value: Buffer.from('stored') }),
      set: async () => true,
      add: async (key: string) => {
        if (key === 'taken') {
          throw new Error('MemJS ADD: Key exists');
        }

        return true;
      },
      delete: async () => false,
      increment: async () => {
        throw new Error('MemJS INCREMENT: Key not found');
      },
      decrement: async () => ({ success: true, value: 4 }),
      flush: async () => ({}),
    };

    const wrapped = wrapMemjsClient(memjs);

    expect(await wrapped.get('found')).toEqual({ value: 'stored', code: MEMCACHED_RES_SUCCESS, message: 'SUCCESS' });
    expect(await wrapped.get('missing')).toEqual({ value: null, code: MEMCACHED_RES_NOTFOUND, message: 'NOT_FOUND' });
    expect(await wrapped.set('k', 'v', 0)).toEqual({ value: true, code: MEMCACHED_RES_SUCCESS, message: 'STORED' });
    expect(await wrapped.add('taken', 'v', 0)).toEqual({
      value: false,
      code: MEMCACHED_RES_NOTSTORED,
      message: 'NOT_STORED',
    });
    expect(await wrapped.del('anything')).toEqual({ value: false, code: MEMCACHED_RES_NOTFOUND, message: 'NOT_FOUND' });
    expect(await wrapped.increment('k', 1)).toEqual({
      value: null,
      code: MEMCACHED_RES_NOTFOUND,
      message: 'NOT_FOUND',
    });
    expect(await wrapped.decrement('k', 1)).toEqual({ value: 4, code: MEMCACHED_RES_SUCCESS, message: 'SUCCESS' });
  });

  it('propagates genuine transport rejections for the store to wrap', async () => {
    const memjs = {
      get: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:11211');
      },
      set: async () => true,
      add: async () => true,
      delete: async () => true,
      increment: async () => ({ success: true, value: 1 }),
      decrement: async () => ({ success: true, value: 1 }),
      flush: async () => ({}),
    };

    const wrapped = wrapMemjsClient(memjs);

    await expect(wrapped.get('k')).rejects.toThrow(/ECONNREFUSED/);

    // Through the store, the same failure is a framework cache exception.
    const storeFromMemjs = new MemcachedStore({ client: wrapped }, 'cache_');
    await expect(storeFromMemjs.get('k')).rejects.toThrow(CacheConnectionException);
  });

  it('reports counter failures distinctly from misses', async () => {
    client.results.increment = [{ value: null, code: MEMCACHED_RES_FAILURE, message: MEMCACHED_MESSAGES.NOT_NUMERIC }];

    await store.put('text', { nested: true }, 3600);
    expect(await store.increment('text')).toBe(false);
  });
});
