/**
 * Opt-in DynamoDB store integration against a live table
 *
 * These tests need the optional @aws-sdk/client-dynamodb peer dependency
 * AND a reachable table (DynamoDB Local or LocalStack included). They stay
 * skipped in normal runs; opt in with:
 *
 *   ORCHESTR_DYNAMODB_TEST=1 \
 *   ORCHESTR_DYNAMODB_ENDPOINT=http://127.0.0.1:8000 \
 *   ORCHESTR_DYNAMODB_TABLE=cache \
 *   npm test
 *
 * The table must use a STRING partition key named `key` (the driver's
 * default attribute name). They prove the conditional expressions the
 * store ships (attribute_not_exists / expires_at comparisons) behave on
 * the real service, not just against the fake's parser.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { DynamoDBStore } from '@/Cache/Stores/DynamoDBStore';

const dynamoModuleName = '@aws-sdk/client-dynamodb';
const dynamoInstalled = await import(dynamoModuleName).then(
  () => true,
  () => false
);

const table = process.env.ORCHESTR_DYNAMODB_TABLE ?? 'cache';
const endpoint = process.env.ORCHESTR_DYNAMODB_ENDPOINT || undefined;
const WITH_REAL_DYNAMO = process.env.ORCHESTR_DYNAMODB_TEST === '1' && dynamoInstalled;

describe.skipIf(!WITH_REAL_DYNAMO)('DynamoDBStore against a live table', () => {
  const namespace = `orchestr-dynamo-test-${Date.now()}_`;
  let store: DynamoDBStore;

  beforeAll(() => {
    store = new DynamoDBStore(
      {
        table,
        region: process.env.ORCHESTR_DYNAMODB_REGION ?? 'us-east-1',
        endpoint,
        key: process.env.AWS_ACCESS_KEY_ID,
        secret: process.env.AWS_SECRET_ACCESS_KEY,
      },
      undefined,
      namespace
    );
  });

  it('round-trips structured values with TTL metadata', async () => {
    expect(await store.put('key', { hello: 'world' }, 60)).toBe(true);
    expect(await store.get('key')).toEqual({ hello: 'world' });
    expect(await store.ttl('key')).toBeGreaterThan(55);

    expect(await store.forget('key')).toBe(true);
    expect(await store.get('key')).toBeNull();
  });

  it('add() uses the conditional put', async () => {
    expect(await store.add('once', 'first', 60)).toBe(true);
    expect(await store.add('once', 'second', 60)).toBe(false);

    await store.forget('once');
  });

  it('increment() runs the optimistic counter loop', async () => {
    await store.put('counter', 5, 60);

    expect(await store.increment('counter')).toBe(6);
    expect(await store.decrement('counter', 2)).toBe(4);

    await store.forget('counter');
  });

  it('locks acquire and release owner-checked', async () => {
    const first = store.lock('resource', 10, 'owner-1');
    const second = store.lock('resource', 10, 'owner-2');

    expect(await first.get()).toBe(true);
    expect(await second.get()).toBe(false);
    expect(await second.release()).toBe(false);
    expect(await first.release()).toBe(true);

    expect(await second.get()).toBe(true);
    await second.release();
  });

  it('flush() clears only this test namespace', async () => {
    await store.put('mine', 'yes', 60);

    expect(await store.flush()).toBe(true);
    expect(await store.get('mine')).toBeNull();
  });
});
