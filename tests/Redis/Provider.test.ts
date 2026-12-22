/**
 * RedisServiceProvider + Redis facade integration
 *
 * The provider binds the shared `redis` manager from `database.redis`
 * configuration (or environment defaults) and wires command events into
 * the application dispatcher. The facade resolves the binding and forwards
 * both manager calls and default-connection commands.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from '@/Facades/Redis';
import { Application } from '@/Foundation/Application';
import { IoRedisConnection } from '@/Redis/Connections/IoRedisConnection';
import { CommandExecuted } from '@/Redis/Events/CommandExecuted';
import { RedisManager } from '@/Redis/RedisManager';
import { RedisServiceProvider } from '@/Redis/RedisServiceProvider';
import { Facade } from '@/Support/Facade';
import { redisApp } from './support/app';
import { FakeRedisClient, fakeClientFactories } from './support/FakeRedisClient';

describe('RedisServiceProvider', () => {
  const envKeys = [
    'REDIS_URL',
    'REDIS_HOST',
    'REDIS_PORT',
    'REDIS_PASSWORD',
    'REDIS_USERNAME',
    'REDIS_DB',
    'REDIS_CACHE_DB',
  ];
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};

    envKeys.forEach((key) => {
      savedEnv![key] = process.env[key];
      delete process.env[key];
    });
  });

  afterEach(() => {
    envKeys.forEach((key) => {
      if (savedEnv![key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv![key];
      }
    });
  });

  it('binds a singleton manager built from database.redis config', () => {
    const { app } = redisApp({
      database: {
        redis: {
          default: 'cache',
          client: 'ioredis',
          connections: {
            default: { host: '127.0.0.1' },
            cache: { host: '10.0.0.5', database: 7 },
          },
        },
      },
    });

    const manager = app.make<RedisManager>('redis');

    expect(app.make('redis')).toBe(manager);
    expect(manager.getDefaultConnection()).toBe('cache');
    expect(manager.connectionConfig('cache')).toMatchObject({ host: '10.0.0.5', database: 7 });
    expect(manager.connectionNames()).toEqual(expect.arrayContaining(['default', 'cache']));
  });

  it('accepts a top-level redis config section', () => {
    const { app } = redisApp({ redis: { connections: { sessions: { host: 'session-host' } } } });

    const manager = app.make<RedisManager>('redis');

    expect(manager.connectionConfig('sessions')).toMatchObject({ host: 'session-host' });
  });

  it('falls back to REDIS_* environment defaults without configuration', () => {
    process.env.REDIS_HOST = 'redis.example';
    process.env.REDIS_PORT = '6380';
    process.env.REDIS_PASSWORD = 's3cret';
    process.env.REDIS_CACHE_DB = '2';

    const app = new Application('/tmp/orchestr-redis-bare');
    app.register(RedisServiceProvider);

    const manager = app.make<RedisManager>('redis');

    expect(manager.connectionConfig('default')).toMatchObject({
      host: 'redis.example',
      port: 6380,
      password: 's3cret',
      database: 0,
    });
    expect(manager.connectionConfig('cache')).toMatchObject({ host: 'redis.example', database: 2 });
  });

  it('works without config or events services', () => {
    const app = new Application('/tmp/orchestr-redis-no-services');
    app.register(RedisServiceProvider);

    const manager = app.make<RedisManager>('redis');

    expect(manager).toBeInstanceOf(RedisManager);
    expect(manager.getEventDispatcher()).toBeNull();
  });

  it('routes command events through the application dispatcher', async () => {
    const { app, events } = redisApp({
      database: { redis: { connections: { live: { client: 'memory' } } } },
    });

    const manager = app.make<RedisManager>('redis');
    const client = new FakeRedisClient();

    // Custom ioredis-shaped driver so no real client library is needed.
    manager.extend('memory', (config, name) => {
      return new IoRedisConnection(config, name, { clientFactory: () => client }).proxy();
    });

    await manager.connection('live').set('live:key', 'live:value');

    expect(events.events).toHaveLength(1);
    expect(events.events[0]).toBeInstanceOf(CommandExecuted);
    expect((events.events[0] as CommandExecuted).connectionName).toBe('live');
    expect(client.strings.get('live:key')).toBe('live:value');
  });

  it('declares the services it provides', () => {
    const { app } = redisApp();
    const provider = new RedisServiceProvider(app);

    expect(provider.provides()).toEqual(['redis']);
  });
});

describe('Redis facade', () => {
  let app: Application;
  let manager: RedisManager;
  let factories: ReturnType<typeof fakeClientFactories>;

  beforeEach(() => {
    app = new Application('/tmp/orchestr-redis-facade');

    factories = fakeClientFactories();
    manager = new RedisManager(
      {
        default: 'default',
        connections: {
          default: { host: '127.0.0.1' },
          cache: { host: '127.0.0.1', database: 1 },
        },
      },
      { clientFactory: factories.clientFactory }
    );

    app.instance('redis', manager);
    Facade.setFacadeApplication(app);
  });

  afterEach(() => {
    Facade.clearResolvedInstance('redis');
    Facade.setFacadeApplication(undefined as any);
  });

  it('resolves named connections through the manager', async () => {
    const cache = Redis.connection('cache');

    expect(cache).toBe(manager.connection('cache'));

    await cache.set('key', 'value');

    expect(factories.clients.get('cache')!.strings.get('key')).toBe('value');
  });

  it('runs commands against the default connection like Laravel', async () => {
    expect(await Redis.set('facade-key', 'facade-value')).toBe('OK');
    expect(await Redis.get('facade-key')).toBe('facade-value');

    expect(factories.clients.get('default')!.commandNames()).toEqual(['set', 'get']);
  });

  it('exposes manager lifecycle operations (connections, purge, disconnect)', async () => {
    await Redis.get('key');

    expect(Object.keys(Redis.connections())).toEqual(['default']);

    Redis.purge('default');
    expect(Redis.connections()).toEqual({});

    await Redis.connection().ping();
    await Redis.disconnect('default');
    expect(Redis.connections()).toEqual({});
  });

  it('returns undefined for commands when no manager is bound', () => {
    Facade.clearResolvedInstance('redis');

    const orphan = new Application('/tmp/orchestr-redis-orphan');
    Facade.setFacadeApplication(orphan);

    expect((Redis as any).get).toBeUndefined();
  });
});
