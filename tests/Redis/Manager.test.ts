/**
 * RedisManager tests
 *
 * Covers the shared resolution surface: named/default connections, lazy
 * client creation and reuse, custom drivers and client factories, key
 * prefixes and database selection, cluster node configuration, and the
 * purge/disconnect lifecycle. Everything runs against fake clients - the
 * optional ioredis dependency is never required (except in the explicit
 * "missing dependency" checks, which verify the actionable error).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type { RedisConfig } from '@/Redis/RedisManager';
import { RedisException } from '@/Redis/Exceptions/RedisException';
import { UnsupportedRedisClientException } from '@/Redis/Exceptions/UnsupportedRedisClientException';
import { RedisManager } from '@/Redis/RedisManager';
import { buildIoRedisClientOptions, normalizeClusterNodes } from '@/Redis/Support/ioRedisClient';
import { FakeRedisClient, fakeClientFactories } from './support/FakeRedisClient';

/**
 * Whether the optional ioredis peer dependency is installed. Non-literal
 * specifier mirrors the module's own lazy import.
 */
const ioredisModuleName = 'ioredis';
const ioredisInstalled = await import(ioredisModuleName).then(
  () => true,
  () => false
);

function makeManager(overrides: Partial<RedisConfig> = {}) {
  const factories = fakeClientFactories();
  const config: RedisConfig = {
    default: 'default',
    client: 'ioredis',
    connections: {
      default: { host: '127.0.0.1', port: 6379, database: 0 },
      cache: { host: '127.0.0.1', port: 6379, password: 'secret', database: 1 },
    },
    ...overrides,
  };

  const manager = new RedisManager(config, { clientFactory: factories.clientFactory });

  return { manager, factories };
}

describe('RedisManager connection resolution', () => {
  let manager: RedisManager;
  let factories: ReturnType<typeof fakeClientFactories>;

  beforeEach(() => {
    ({ manager, factories } = makeManager());
  });

  it('resolves and caches the configured named connection', async () => {
    const cache = manager.connection('cache');

    expect(cache.getName()).toBe('cache');
    expect(manager.connection('cache')).toBe(cache);

    await cache.set('users:1', 'ada');

    const client = factories.clients.get('cache')!;
    expect(client.strings.get('users:1')).toBe('ada');
    expect(client.options.database).toBeUndefined();
    expect(client.options.db).toBe(1);
    expect(client.options.password).toBe('secret');
  });

  it('uses the default connection when no name is given', async () => {
    const connection = manager.connection();

    expect(connection.getName()).toBe('default');
    expect(manager.connection()).toBe(connection);

    await connection.set('key', 'value');

    expect(factories.clients.has('cache')).toBe(false);
    expect(factories.clients.get('default')!.strings.get('key')).toBe('value');
  });

  it('creates clients lazily and reuses them across commands', async () => {
    const cache = manager.connection('cache');

    // Resolving alone never touches the client factory.
    expect(factories.created).toHaveLength(0);

    await cache.set('a', '1');
    await cache.get('a');

    expect(factories.created.filter((entry) => entry.name === 'cache')).toHaveLength(1);
  });

  it('rejects unconfigured connection names clearly', () => {
    expect(() => manager.connection('sidekiq')).toThrowError(RedisException);
    expect(() => manager.connection('sidekiq')).toThrow('Redis connection [sidekiq] is not configured.');
  });

  it('lists resolved connections and configured names', async () => {
    expect(manager.connections()).toEqual({});

    await manager.connection('cache').ping();

    expect(Object.keys(manager.connections())).toEqual(['cache']);
    expect(manager.connectionNames()).toEqual(expect.arrayContaining(['default', 'cache']));
  });

  it('accepts Laravel-style connections at the config root', async () => {
    const factories2 = fakeClientFactories();
    const legacy = new RedisManager(
      { client: 'ioredis', cache: { host: 'localhost', database: 2 } },
      {
        clientFactory: factories2.clientFactory,
      }
    );

    await legacy.connection('cache').set('k', 'v');

    expect(factories2.clients.get('cache')!.options.db).toBe(2);
  });

  it('falls back to the literal default name without config', () => {
    const bare = new RedisManager({ connections: { default: {} } });

    expect(bare.getDefaultConnection()).toBe('default');
    expect(bare.connection().getName()).toBe('default');
  });
});

describe('RedisManager lifecycle', () => {
  let manager: RedisManager;
  let factories: ReturnType<typeof fakeClientFactories>;

  beforeEach(() => {
    ({ manager, factories } = makeManager());
  });

  it('purge() drops only the named resolved connection', async () => {
    const cache = manager.connection('cache');
    const other = manager.connection();

    await cache.ping();
    manager.purge('cache');

    expect(manager.connections()['cache']).toBeUndefined();
    expect(manager.connection('cache')).not.toBe(cache);
    expect(manager.connection()).toBe(other);
  });

  it('disconnect() closes the connection and forgets it', async () => {
    const cache = manager.connection('cache');
    await cache.ping();

    await manager.disconnect('cache');

    expect(factories.clients.get('cache')!.quitCount).toBe(1);
    expect(manager.connections()).toEqual({});

    // Other connections stay untouched and usable.
    const other = manager.connection();
    await other.ping();
    expect(factories.clients.get('default')!.quitCount).toBe(0);
  });

  it('reconnects with a fresh client after disconnect', async () => {
    const cache = manager.connection('cache');
    await cache.ping();
    await cache.disconnect();

    await cache.ping();

    expect(factories.created.filter((entry) => entry.name === 'cache')).toHaveLength(2);
    expect(cache.getName()).toBe('cache');
  });

  it('disconnectAll() closes every resolved connection', async () => {
    await manager.connection().ping();
    await manager.connection('cache').ping();

    await manager.disconnectAll();

    expect(manager.connections()).toEqual({});
    expect(factories.clients.get('default')!.quitCount).toBe(1);
    expect(factories.clients.get('cache')!.quitCount).toBe(1);
  });
});

describe('RedisManager drivers', () => {
  it('routes unsupported client drivers to a clear failure', () => {
    const manager = new RedisManager({ client: 'predis', connections: { default: {} } });

    expect(() => manager.connection()).toThrowError(UnsupportedRedisClientException);
    expect(() => manager.connection()).toThrow(/Redis client \[predis\] is not supported/);
    expect(() => manager.connection()).toThrow(/Available clients: ioredis/);
  });

  it('registers custom drivers through extend()', async () => {
    const manager = new RedisManager({ connections: { memory: { client: 'memory' } } });
    const store = new Map<string, string>();
    const calls: Array<{ command: string; args: any[] }> = [];

    let resolved = 0;
    manager.extend('memory', (config, name) => {
      resolved++;

      const connection = {
        getName: () => name,
        setName: () => connection,
        command: async (command: string, ...args: any[]) => {
          calls.push({ command, args });

          if (command === 'set') {
            store.set(args[0], args[1]);
            return 'OK';
          }

          return store.get(args[0]) ?? null;
        },
        client: async () => ({}),
        isCluster: () => false,
        disconnect: async () => {},
        setEventDispatcher: () => connection,
        enableEvents: () => connection,
        disableEvents: () => connection,
      };

      return connection as any;
    });

    const memory = manager.connection('memory');
    await memory.set('key', 'value');
    expect(await memory.get('key')).toBe('value');
    expect(manager.connection('memory')).toBe(memory);

    expect(resolved).toBe(1);
    expect(calls.map((call) => call.command)).toEqual(['set', 'get']);
  });

  it('honours per-connection client drivers alongside the manager default', () => {
    const manager = new RedisManager({ client: 'memory', connections: { memory: { client: 'memory' } } });
    manager.extend('memory', (_config, name) => ({ getName: () => name }) as any);

    expect(manager.getDriver()).toBe('memory');
    expect(manager.connection('memory').getName()).toBe('memory');

    manager.setDriver('ioredis');
    expect(manager.getDriver()).toBe('ioredis');
  });

  it('forwards commands to the default connection via call()', async () => {
    const { manager, factories } = makeManager();

    expect(await manager.call('set', 'key', 'value')).toBe('OK');
    expect(await manager.call('get', 'key')).toBe('value');
    expect(factories.clients.get('default')!.commandNames()).toEqual(['set', 'get']);
  });
});

describe('RedisManager cluster configuration', () => {
  it('resolves cluster nodes through the cluster factory', async () => {
    const clusters: Array<{ nodes: any[]; options: Record<string, any> }> = [];

    const manager = new RedisManager(
      {
        connections: {
          shards: {
            cluster: true,
            nodes: ['127.0.0.1:7000', { host: '127.0.0.1', port: 7001 }],
            password: 'cluster-secret',
          },
        },
      },
      {
        clusterFactory: (nodes, options) => {
          clusters.push({ nodes, options });

          return new FakeRedisClient(options);
        },
      }
    );

    const shards = manager.connection('shards');
    expect(shards.isCluster()).toBe(true);

    await shards.set('key', 'value');

    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.nodes).toEqual([
      { host: '127.0.0.1', port: 7000 },
      { host: '127.0.0.1', port: 7001 },
    ]);
    expect(clusters[0]!.options.redisOptions.password).toBe('cluster-secret');
    expect(clusters[0]!.options.redisOptions.host).toBeUndefined();
  });

  it('reads clusters from the Laravel-style clusters block', async () => {
    const seen: any[][] = [];

    const manager = new RedisManager(
      { clusters: { option: ['10.0.0.1:6379', '10.0.0.2:6379'] } },
      {
        clusterFactory: (nodes) => {
          seen.push(nodes);

          return new FakeRedisClient();
        },
      }
    );

    expect(manager.connectionNames()).toContain('option');
    await manager.connection('option').ping();
    expect(seen[0]).toEqual([
      { host: '10.0.0.1', port: 6379 },
      { host: '10.0.0.2', port: 6379 },
    ]);
  });

  it('fails clearly for clusters without nodes', async () => {
    const manager = new RedisManager({ connections: { empty: { cluster: true } } });

    await expect(manager.connection('empty').ping()).rejects.toThrow(/has no nodes/);
  });
});

describe('Redis configuration mapping', () => {
  it('maps Laravel connection settings onto ioredis options', () => {
    const options = buildIoRedisClientOptions({
      host: 'redis.internal',
      port: '6380',
      username: 'orchestr',
      password: 'secret',
      database: 3,
      prefix: 'app_',
      timeout: 2.5,
      read_timeout: 4,
      retry_interval: 0.2,
      tls: true,
      parameters: { family: 4 },
      options: { keepAlive: 300 },
    });

    expect(options).toMatchObject({
      host: 'redis.internal',
      port: 6380,
      username: 'orchestr',
      password: 'secret',
      db: 3,
      keyPrefix: 'app_',
      connectTimeout: 2500,
      commandTimeout: 4000,
      tls: {},
      family: 4,
      keepAlive: 300,
    });

    expect(options.retryStrategy(1)).toBe(200);
  });

  it('prefers db over defaults and skips empty values', () => {
    const options = buildIoRedisClientOptions({ db: 0 });

    expect(options.db).toBe(0);
    expect(options.host).toBeUndefined();
    expect(options.keyPrefix).toBeUndefined();
  });

  it('merges the global options block into every connection', async () => {
    const factories = fakeClientFactories();
    const manager = new RedisManager(
      {
        options: { prefix: 'global_' },
        connections: {
          bare: {},
          owned: { prefix: 'own_' },
        },
      },
      { clientFactory: factories.clientFactory }
    );

    await manager.connection('bare').ping();
    await manager.connection('owned').ping();

    expect(factories.clients.get('bare')!.options.keyPrefix).toBe('global_');
    expect(factories.clients.get('owned')!.options.keyPrefix).toBe('own_');
  });

  it('normalizes cluster node entries and rejects malformed ones', () => {
    expect(normalizeClusterNodes(['host:1234', { host: 'other', port: 1 }])).toEqual([
      { host: 'host', port: 1234 },
      { host: 'other', port: 1 },
    ]);

    expect(() => normalizeClusterNodes(['broken'])).toThrow(/host:port/);
    expect(() => normalizeClusterNodes([{ host: 'x' } as any])).toThrow(/host and a port/);
  });
});

describe('RedisManager without the optional ioredis dependency', () => {
  it.skipIf(ioredisInstalled)('fails with an actionable message only when a real client is resolved', async () => {
    const manager = new RedisManager({ connections: { live: { host: '127.0.0.1' } } });
    const connection = manager.connection('live');

    // Resolution itself is fine; only running a command needs ioredis.
    expect(connection.getName()).toBe('live');
    await expect(connection.get('key')).rejects.toThrow(/ioredis/);
    await expect(connection.get('key')).rejects.toThrow(/npm install ioredis/);
  });
});
