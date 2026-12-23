/**
 * DynamoDBStore contract tests
 *
 * Exercises the shared cache Store contract plus the DynamoDB-specific
 * extras (Laravel item layout with TTL metadata, optimistic counter
 * retries, batch chunking, prefix-scoped flushes, item-size guards and
 * error mapping) against an in-memory DynamoDB double, so the optional
 * AWS SDK and a live table are not required.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { CacheConnectionException } from '@/Cache/CacheConnectionException';
import { MissingDynamoDbDependencyException } from '@/Cache/MissingDynamoDbDependencyException';
import { Repository } from '@/Cache/Repository';
import {
  DynamoDBStore,
  DYNAMO_BATCH_SIZE,
  DYNAMO_FOREVER_SECONDS,
  DYNAMO_LOCK_DEFAULT_SECONDS,
} from '@/Cache/Stores/DynamoDBStore';
import { FakeDynamoDbClient, awsError } from './support/FakeDynamoDbClient';
import { runStoreContract } from './support/storeContract';

let client: FakeDynamoDbClient;

function makeStore(): DynamoDBStore {
  return new DynamoDBStore({ client, table: 'cache' }, undefined, 'cache_');
}

beforeEach(() => {
  client = new FakeDynamoDbClient();
});

runStoreContract('DynamoDBStore', () => makeStore(), { lockProvider: true, ttl: true });

/**
 * Whether the optional AWS SDK package is installed. The lazy-connect error
 * path only exists when it is not; non-literal specifier mirrors the
 * driver's own lazy import.
 */
const dynamoModuleName = '@aws-sdk/client-dynamodb';
const dynamoInstalled = await import(dynamoModuleName).then(
  () => true,
  () => false
);

describe('DynamoDBStore specifics', () => {
  let store: DynamoDBStore;

  beforeEach(() => {
    store = makeStore();
  });

  it('writes the Laravel item layout with TTL metadata', async () => {
    await store.put('greeting', { hello: 'world' }, 60);

    const item = client.items.get('cache_greeting');

    expect(item?.key).toEqual({ S: 'cache_greeting' });
    expect(item?.value).toEqual({ S: JSON.stringify({ hello: 'world' }) });
    expect(Number(item?.expires_at?.N)).toBe(Math.floor(Date.now() / 1000) + 60);
  });

  it('stores numbers under the N attribute so counter arithmetic works', async () => {
    await store.put('count', 42, 60);

    expect(client.items.get('cache_count')?.value).toEqual({ N: '42' });
    expect(await store.get('count')).toBe(42);
  });

  it('forever() writes a five-year expiration horizon', async () => {
    await store.forever('key', 'value');

    const expires = Number(client.items.get('cache_key')?.expires_at?.N);

    expect(expires).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + DYNAMO_FOREVER_SECONDS - 5);
  });

  it('reads configured attribute names instead of the defaults', async () => {
    const shaped = new FakeDynamoDbClient({ keyAttribute: 'id', valueAttribute: 'v', expirationAttribute: 'e' });
    const custom = new DynamoDBStore(
      { client: shaped, table: 'cache', keyAttribute: 'id', valueAttribute: 'v', expirationAttribute: 'e' },
      undefined,
      'cache_'
    );

    await custom.put('key', 'value', 60);

    expect(shaped.items.get('cache_key')?.id).toEqual({ S: 'cache_key' });
    expect(shaped.items.get('cache_key')?.v).toEqual({ S: JSON.stringify('value') });
    expect(await custom.get('key')).toBe('value');
  });

  it('add() is a conditional put and expires-aware', async () => {
    expect(await store.add('key', 'first', 60)).toBe(true);
    expect(await store.add('key', 'second', 60)).toBe(false);
    expect(await store.get('key')).toBe('first');

    // An expired row does not block a new add (Laravel's OR expires_at < now).
    await store.put('taken', 'old', 2);
    vi.useFakeTimers();
    vi.advanceTimersByTime(3000);
    expect(await store.add('taken', 'new', 60)).toBe(true);
    vi.useRealTimers();
  });

  it('increment() retries optimistically when a condition race is lost', async () => {
    await store.put('counter', 10, 3600);

    // First attempt fails as if another writer had just touched the row;
    // the seed put then loses its own race, and the next update succeeds.
    const racing = new FakeDynamoDbClient();
    racing.items.set('cache_counter', {
      key: { S: 'cache_counter' },
      value: { N: '10' },
      expires_at: { N: String(Math.floor(Date.now() / 1000) + 3600) },
    });
    racing.rejections.updateItem = [awsError('ConditionalCheckFailedException', 'The conditional request failed')];

    const racer = new DynamoDBStore(
      { client: racing, table: 'cache', retryDelayMs: 1, retryWindowMs: 500 },
      undefined,
      'cache_'
    );

    expect(await racer.increment('counter', 2)).toBe(12);
    expect(racing.requests.updateItem.length).toBe(2);
  });

  it('increment() on a non-numeric payload drops the key and reports false', async () => {
    await store.put('text', 'not-a-number', 3600);

    expect(await store.increment('text')).toBe(false);
    expect(await store.get('text')).toBeNull();
  });

  it('decrement() on a missing key seeds the counter at zero', async () => {
    expect(await store.decrement('counter', 4)).toBe(0);
    expect(client.items.get('cache_counter')?.value).toEqual({ N: '0' });
  });

  it('many() chunks batch reads to the service limit', async () => {
    const keys = Array.from({ length: DYNAMO_BATCH_SIZE + 50 }, (_, index) => `key-${index}`);
    await store.putMany(Object.fromEntries(keys.map((key) => [key, key])), 3600);

    const values = await store.many<string>([...keys, 'missing']);

    expect(client.requests.batchGetItem.length).toBe(2);
    expect(client.requests.batchGetItem[0]!.RequestItems.cache.Keys.length).toBe(DYNAMO_BATCH_SIZE);
    expect(values['key-0']).toBe('key-0');
    expect(values['missing']).toBeNull();
  });

  it('putMany() re-offers unprocessed writes until they land', async () => {
    client.unprocessedWrites = 1;

    expect(await store.putMany({ a: 1, b: 2 }, 3600)).toBe(true);

    expect(client.requests.batchWriteItem.length).toBe(2);
    expect(await store.many(['a', 'b'])).toEqual({ a: 1, b: 2 });
  });

  it('flush() only deletes keys carrying the store prefix', async () => {
    await store.put('mine', 'yes', 3600);
    client.items.set('someone-elses', {
      key: { S: 'someone-elses' },
      value: { S: '"keep me"' },
      expires_at: { N: String(Math.floor(Date.now() / 1000) + 60) },
    });

    expect(await store.flush()).toBe(true);
    expect(await store.get('mine')).toBeNull();
    expect(client.items.has('someone-elses')).toBe(true);
  });

  it('flush() pages through multi-page scans', async () => {
    client.scanPageSize = 2;

    for (let index = 0; index < 5; index++) {
      await store.put(`key-${index}`, index, 3600);
    }

    expect(await store.flush()).toBe(true);

    expect(client.requests.scan.length).toBeGreaterThan(1);
    expect(client.items.size).toBe(0);
  });

  it('guards the configured item size before the round trip', async () => {
    const strict = new DynamoDBStore({ client, table: 'cache', maxItemSizeBytes: 64 }, undefined, 'cache_');

    await expect(strict.put('big', { data: 'x'.repeat(500) }, 60)).rejects.toThrow(CacheConnectionException);
    await expect(strict.put('big', { data: 'x'.repeat(500) }, 60)).rejects.toThrow(/exceeds the configured limit/);

    // The guard also stopped the write from reaching the table.
    expect(client.items.has('cache_big')).toBe(false);
  });

  it('digests keys that exceed the partition-key length limit', async () => {
    const longKey = `session:${'x'.repeat(2100)}`;

    await store.put(longKey, 'value', 60);

    const stored = Array.from(client.items.keys()).find(
      (key) => key.startsWith('cache_') && key.length > 'cache_'.length + 60
    );
    expect(stored).toBeDefined();
    expect((stored ?? '').length).toBeLessThanOrEqual(2048);
    expect(await store.get(longKey)).toBe('value');
  });

  it('surfaces provider failures as cache exceptions with the cause intact', async () => {
    const failure = new Error('Network error');

    client.rejections.getItem = [failure];
    await expect(store.get('key')).rejects.toThrow(CacheConnectionException);

    client.rejections.putItem = [failure];
    await expect(store.put('key', 'value', 60)).rejects.toThrow(/Network error/);

    client.rejections.batchGetItem = [failure];
    await expect(store.many(['a'])).rejects.toBeInstanceOf(CacheConnectionException);
  });

  it('maps throttling beyond the retry window to a cache exception', async () => {
    const strict = new DynamoDBStore({ client, table: 'cache', retryWindowMs: 0 }, undefined, 'cache_');

    client.unprocessedWrites = 1;

    await expect(strict.putMany({ a: 1 }, 60)).rejects.toThrow(/unprocessed after/);
  });

  it('refreshIfOwned extends the TTL only for the matching owner', async () => {
    await store.add('lock', 'owner-1', 10);

    expect(await store.refreshIfOwned('lock', 'owner-1', 120)).toBe(true);
    expect(Number(client.items.get('cache_lock')?.expires_at?.N)).toBe(Math.floor(Date.now() / 1000) + 120);

    expect(await store.refreshIfOwned('lock', 'owner-2', 120)).toBe(false);
  });

  it('locks without a TTL fall back to the one-day default', async () => {
    await store.lock('resource').get();

    const expires = Number(client.items.get('cache_resource')?.expires_at?.N);

    expect(expires).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + DYNAMO_LOCK_DEFAULT_SECONDS - 5);
  });

  it('repository.lock() goes through the conditional-put lock', async () => {
    const repository = new Repository(store);
    const lock = repository.lock('resource', 30, 'owner-1');

    expect(await lock.get()).toBe(true);
    expect(client.items.get('cache_resource')?.value).toEqual({ S: JSON.stringify('owner-1') });

    expect(await new Repository(store).lock('resource', 30, 'owner-2').get()).toBe(false);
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

  it('builds the client lazily and reuses it across operations', async () => {
    let created = 0;
    const lazy = new DynamoDBStore(
      {
        clientFactory: () => {
          created++;

          return client;
        },
        table: 'cache',
      },
      undefined,
      'cache_'
    );

    expect(created).toBe(0);

    await lazy.put('key', 'value', 60);
    await lazy.get('key');
    await lazy.many(['key']);

    expect(created).toBe(1);
  });

  it('leaves injected clients open on disconnect and destroys store-built ones', async () => {
    await store.put('key', 'value', 60);
    await store.disconnect();

    expect(client.destroyed).toBe(false);

    const owned = new FakeDynamoDbClient();
    const built = new DynamoDBStore({ clientFactory: () => owned, table: 'cache' }, undefined, 'cache_');
    await built.put('key', 'value', 60);
    await built.disconnect();

    expect(owned.destroyed).toBe(true);
  });

  it.skipIf(dynamoInstalled)('reports a helpful error when the AWS SDK is not installed', async () => {
    const lazyStore = new DynamoDBStore({ table: 'cache', region: 'us-east-1' }, undefined, 'cache_');

    await expect(lazyStore.get('key')).rejects.toThrow(MissingDynamoDbDependencyException);
    await expect(lazyStore.get('key')).rejects.toThrow(/npm install @aws-sdk\/client-dynamodb/);
  });
});
