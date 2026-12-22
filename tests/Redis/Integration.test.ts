/**
 * Shared Redis manager across cache and queue
 *
 * Proves the acceptance criteria end to end with fake clients: named
 * connection resolution + purge scoping, cache and queue sharing one
 * manager connection without owning or disconnecting each other's client,
 * and command events (with bounded, secret-free parameters) observed by
 * the application dispatcher for both features.
 */

import { FakeRedisClient as QueueFakeRedisClient } from '@tests/Queue/support/FakeRedisClient';
import { describe, it, expect, beforeEach } from 'vitest';
import type { QueueConnectionConfig } from '@/Queue/QueueManager';
import { Repository } from '@/Cache/Repository';
import { RedisStore } from '@/Cache/Stores/RedisStore';
import { RedisDriver } from '@/Queue/Drivers/RedisDriver';
import { Job } from '@/Queue/Job';
import { CommandExecuted } from '@/Redis/Events/CommandExecuted';
import { RedisManager } from '@/Redis/RedisManager';
import { RecordingDispatcher } from './support/app';
import { FakeRedisClient } from './support/FakeRedisClient';

class IntegrationJob extends Job {
  async handle(): Promise<void> {
    // marker job
  }
}

let events: RecordingDispatcher;
let cacheClient: FakeRedisClient;
let queueClient: QueueFakeRedisClient;
let manager: RedisManager;

beforeEach(() => {
  events = new RecordingDispatcher();
  cacheClient = new FakeRedisClient();
  queueClient = new QueueFakeRedisClient();

  manager = new RedisManager(
    {
      default: 'default',
      connections: {
        default: {},
        cache: { database: 1, password: 'cache-secret' },
        queue: {},
      },
    },
    {
      dispatcher: events,
      clientFactory: (_options, _config, name) => (name === 'queue' ? (queueClient as any) : (cacheClient as any)),
    }
  );
});

function commandEvents(): CommandExecuted[] {
  return events.events.filter((event): event is CommandExecuted => event instanceof CommandExecuted);
}

describe('direct injection stays supported (backwards compatibility)', () => {
  it('accepts a bare client, a config client, a resolved connection, and a config-named manager', async () => {
    const client = new FakeRedisClient();

    const bare = new RedisStore(client, 'bare_');
    expect(await bare.put('k', 'v', 60)).toBe(true);
    expect(client.strings.get('bare_k')).toBe(JSON.stringify('v'));

    const viaConfig = new RedisStore({ client }, 'cfg_');
    expect(await viaConfig.put('k', 'v', 60)).toBe(true);
    expect(await viaConfig.get('k')).toBe('v');

    const viaConnection = new RedisStore(manager.connection('cache'), 'conn_');
    expect(await viaConnection.put('k', 'v', 60)).toBe(true);
    expect(cacheClient.strings.get('conn_k')).toBe(JSON.stringify('v'));

    const viaManagerKey = new RedisStore({ redis: manager, connection: 'cache' }, 'key_');
    expect(await viaManagerKey.put('k', 'v', 60)).toBe(true);
    expect(cacheClient.strings.get('key_k')).toBe(JSON.stringify('v'));
  });

  it('queue driver honours an injected client over the manager', async () => {
    const direct = new QueueFakeRedisClient();
    const driver = new RedisDriver({ driver: 'redis', redis: manager, connection: 'queue' }, direct as any);

    await driver.push(new IntegrationJob());

    expect(direct.lists.get('orchestr:default')).toHaveLength(1);
    expect(queueClient.lists.size).toBe(0);
  });
});

describe('cache and queue on one shared manager', () => {
  it('runs the cache store through its named connection', async () => {
    const store = new RedisStore(manager, 'cache', 'cache_');
    const repository = new Repository(store);

    await repository.put('user:1', { name: 'Ada' }, 60);
    expect(await repository.get('user:1')).toEqual({ name: 'Ada' });

    expect(cacheClient.strings.get('cache_user:1')).toBe(JSON.stringify({ name: 'Ada' }));
    expect(commandEvents().map((event) => `${event.connectionName}.${event.command}`)).toEqual([
      'cache.set',
      'cache.get',
    ]);
  });

  it('runs the queue driver through its own connection', async () => {
    const config: QueueConnectionConfig = {
      driver: 'redis',
      redis: manager,
      connection: 'queue',
      prefix: 'orchestr',
      queue: 'default',
    };
    const driver = new RedisDriver(config);
    const job = new IntegrationJob();

    const id = await driver.push(job);
    const popped = await driver.pop();

    expect(popped).not.toBeNull();
    expect(popped!.id).toBe(id);
    expect(popped!.attempts).toBe(1);

    const cacheEvents = commandEvents().filter((event) => event.connectionName === 'cache');
    expect(cacheEvents).toHaveLength(0);
    expect(queueClient.lists.size + queueClient.hashes.size).toBeGreaterThan(0);
  });

  it('shares one underlying client when both features name the same connection', async () => {
    const shared = new FakeRedisClient();
    const sharedManager = new RedisManager({ connections: { jobs: {} } }, { clientFactory: () => shared });

    const store = new RedisStore(sharedManager, 'jobs', 'shared_');
    const driver = new RedisDriver({ driver: 'redis', redis: sharedManager, connection: 'jobs', queue: 'emails' });

    await store.put('marker', 'value', 60);
    const jobId = await driver.push(new IntegrationJob(), 'emails');

    // One connection, one client, both features working through it.
    expect(store.getConnectionName()).toBe('jobs');
    expect(driver.getRedisConnection()).toBe('jobs');
    expect(sharedManager.connection('jobs')).toBe(sharedManager.connection('jobs'));
    expect(shared.strings.get('shared_marker')).toBe(JSON.stringify('value'));
    expect(shared.lists.get('orchestr:emails')).toEqual([jobId]);
    expect(shared.hashes.get('orchestr:payloads')!.has(jobId)).toBe(true);
  });

  it('never disconnects a shared client from feature code', async () => {
    const store = new RedisStore(manager, 'cache', 'cache_');
    const driver = new RedisDriver({ driver: 'redis', redis: manager, connection: 'queue' });

    await store.put('key', 'value', 60);
    await driver.push(new IntegrationJob());

    await store.disconnect();
    await driver.disconnect();

    expect(cacheClient.quitCount).toBe(0);
    expect((queueClient as any).quitCount ?? 0).toBe(0);

    // Both features keep working on their untouched manager connections.
    expect(await store.get('key')).toBe('value');

    const popped = await driver.pop();
    expect(popped).not.toBeNull();

    // Only the manager closes clients.
    await manager.disconnect('cache');
    expect(cacheClient.quitCount).toBe(1);
  });

  it('re-resolves through the manager after a purge without stranding callers', async () => {
    const store = new RedisStore(manager, 'cache', 'cache_');
    const before = manager.connection('cache');

    await store.put('key', 'value', 60);
    manager.purge('cache');

    const after = manager.connection('cache');
    expect(after).not.toBe(before);

    // The store resolves the current connection per operation.
    await store.put('key2', 'value2', 60);
    expect(await store.get('key2')).toBe('value2');
  });

  it('reports command events with bounded, secret-free parameters for both features', async () => {
    const store = new RedisStore(manager, 'cache', 'cache_');
    const driver = new RedisDriver({ driver: 'redis', redis: manager, connection: 'queue' });

    await store.put('session:42', 'otp:9931', 120);
    await driver.push(new IntegrationJob());

    const setEvent = commandEvents().find((event) => event.command === 'set')!;
    expect(setEvent.connectionName).toBe('cache');
    expect(setEvent.parameters[0]).toBe('cache_session:42');
    expect(setEvent.parameters[1]).toBe('[payload]');
    expect(setEvent.parameters[2]).toBe('EX');
    expect(setEvent.parameters[3]).toBe(120);

    const json = JSON.stringify(commandEvents().map((event) => event.toJSON()));
    expect(json).not.toContain('otp:9931');
    expect(json).not.toContain('cache-secret');

    const queueEvents = commandEvents().filter((event) => event.connectionName === 'queue');
    expect(queueEvents.length).toBeGreaterThan(0);
  });
});
