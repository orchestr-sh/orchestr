/**
 * Redis connection proxy tests
 *
 * The connection wrapper must forward commands without reimplementing
 * them, preserve client return values, wrap pipelines/transactions/Lua/
 * pub-sub onto the underlying client, and dispatch CommandExecuted events
 * with timing and connection metadata while keeping configured secrets and
 * payload values out of the event parameters.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type { Event } from '@/Events/Event';
import { CommandExecuted } from '@/Redis/Events/CommandExecuted';
import { CommandFailed } from '@/Redis/Events/CommandFailed';
import { RedisException } from '@/Redis/Exceptions/RedisException';
import { RedisManager } from '@/Redis/RedisManager';
import { causedByLostConnection } from '@/Redis/Support/lostConnections';
import { RecordingDispatcher } from './support/app';
import { FakeRedisClient } from './support/FakeRedisClient';

const ioredisModuleName = 'ioredis';
const ioredisInstalled = await import(ioredisModuleName).then(
  () => true,
  () => false
);

let events: RecordingDispatcher;
let client: FakeRedisClient;
let manager: RedisManager;

function setup(configOverrides: Record<string, any> = {}) {
  events = new RecordingDispatcher();
  client = new FakeRedisClient();

  manager = new RedisManager(
    {
      default: 'cache',
      options: { prefix: 'app_' },
      connections: {
        cache: { host: '127.0.0.1', port: 6379, password: 'hunter2', username: 'admin', ...configOverrides },
      },
    },
    {
      dispatcher: events as any,
      // A closed fake is replaced with a live one, like the real client
      // library's reconnect-on-demand behaviour.
      clientFactory: () => {
        if (client.closed) {
          client = new FakeRedisClient();
        }

        return client;
      },
    }
  );

  return manager.connection('cache');
}

describe('Connection command proxy', () => {
  let connection: any;

  beforeEach(() => {
    connection = setup();
  });

  it('forwards normal Redis commands to the client and keeps return values', async () => {
    expect(await connection.set('key', 'value')).toBe('OK');
    expect(await connection.get('key')).toBe('value');
    expect(await connection.incrby('counter', 5)).toBe(5);
    expect(await connection.incrby('counter', 2)).toBe(7);
    expect(await connection.del('key')).toBe(1);
    expect(await connection.ping()).toBe('PONG');

    expect(client.commandNames()).toEqual(['set', 'get', 'incrby', 'incrby', 'del', 'ping']);
  });

  it('exposes the resolved client and rejects unknown commands', async () => {
    expect(await connection.client()).toBe(client);

    await expect(connection.thisIsNotARedisCommand('x')).rejects.toThrowError(RedisException);
    await expect(connection.thisIsNotARedisCommand('x')).rejects.toThrow(/is not supported by the client/);
  });

  it('does not treat await-internal properties as commands', () => {
    expect(connection.then).toBeUndefined();
    expect(connection.asymmetricMatch).toBeUndefined();
  });
});

describe('Connection command events', () => {
  let connection: any;

  beforeEach(() => {
    connection = setup();
  });

  function executed(): CommandExecuted[] {
    return events.events.filter((event): event is CommandExecuted => event instanceof CommandExecuted);
  }

  it('dispatches CommandExecuted with command, parameters, timing, and connection', async () => {
    await connection.set('users:1', 'ada');

    const [event] = executed();
    expect(event).toBeInstanceOf(CommandExecuted);
    expect(event!.command).toBe('set');
    expect(event!.parameters).toEqual(['users:1', '[payload]']);
    expect(typeof event!.time).toBe('number');
    expect(event!.time).toBeGreaterThanOrEqual(0);
    expect(event!.connectionName).toBe('cache');
    expect(event!.redisConnection).toBe(connection);
  });

  it('bounds parameters: first key plus flags/numbers stay, payloads are masked', async () => {
    await connection.set('cache:lock:order-1', 'a-very-secret-payload-value', 'EX', 30, 'NX');

    const [event] = executed();
    expect(event!.command).toBe('set');
    expect(event!.parameters).toEqual(['cache:lock:order-1', '[payload]', 'EX', 30, 'NX']);
    expect(JSON.stringify(event!.toJSON())).not.toContain('a-very-secret-payload-value');
  });

  it('never reports configured passwords or usernames, even when passed as arguments', async () => {
    await connection.auth('admin', 'hunter2');

    const [event] = executed();
    expect(event!.parameters).toEqual(['[redacted]', '[redacted]']);

    const json = JSON.stringify(events.events.map((event: Event) => (event as any).toJSON?.() ?? null));
    expect(json).not.toContain('hunter2');
  });

  it('caps the number and length of reported parameters', async () => {
    const longKey = `key:${'x'.repeat(200)}`;
    await connection.command('get', longKey, 'extra', 'more', 'even-more', 'fifth', 'sixth-overflow');

    const [event] = executed();
    expect(event!.parameters.length).toBeLessThanOrEqual(5);
    expect(event!.parameters[0]).toMatch(/^key:x{50,60}…$/);
  });

  it('masks Lua scripts and reports the key count', async () => {
    await connection.eval('return redis.call("get", KEYS[1])', 1, 'mykey', 'secret-payload');

    const [event] = executed();
    expect(event!.command).toBe('eval');
    expect(event!.parameters[0]).toBe(`[script:${'return redis.call("get", KEYS[1])'.length}]`);
    expect(event!.parameters[1]).toBe(1);
    expect(event!.parameters).not.toContain('secret-payload');
  });

  it('keeps channel names visible for pub/sub commands', async () => {
    await connection.subscribe('orders.created', () => {});
    await connection.publish('orders.created', 'payload-body');

    const pubsub = executed().filter((event) => event.command === 'publish');
    expect(pubsub[0]!.parameters).toEqual(['orders.created', '[payload]']);
  });

  it('can include payload values when explicitly configured', async () => {
    const openEvents = new RecordingDispatcher();
    const fake = new FakeRedisClient();
    const openManager = new RedisManager(
      { connections: { cache: {} }, events: { payload_values: true } },
      { dispatcher: openEvents as any, clientFactory: () => fake }
    );

    await openManager.connection('cache').set('key', 'visible-payload', 'EX', 5);

    const event = openEvents.events[0] as CommandExecuted;
    expect(event.parameters).toEqual(['key', 'visible-payload', 'EX', 5]);
  });

  it('respects disableEvents/enableEvents on the manager', async () => {
    manager.disableEvents();
    await connection.get('key');
    expect(executed()).toHaveLength(0);

    manager.enableEvents();
    await connection.get('key');
    expect(executed()).toHaveLength(1);
  });
});

describe('Connection pipelines and transactions', () => {
  let connection: any;

  beforeEach(() => {
    connection = setup();
  });

  it('runs a pipeline callback through the client and preserves exec results', async () => {
    await connection.set('a', 'first');

    const results = await connection.pipeline(async (pipeline: any) => {
      pipeline.get('a');
      pipeline.set('b', 'second');
    });

    expect(results).toEqual([
      [null, 'first'],
      [null, 'OK'],
    ]);
    expect(client.commandNames()).toEqual(['set', 'pipeline', 'get', 'set', 'pipeline.exec']);

    const event = events.events.filter((event) => event instanceof CommandExecuted).at(-1) as CommandExecuted;
    expect(event.command).toBe('pipeline');
    expect(event.parameters).toEqual([2]);
  });

  it('returns the raw pipeline for fluent use without a callback', async () => {
    const pipeline = await connection.pipeline();

    pipeline.set('x', '1');
    pipeline.set('y', '2');
    const results = await pipeline.exec();

    expect(results).toEqual([
      [null, 'OK'],
      [null, 'OK'],
    ]);
  });

  it('runs transactions through multi/exec preserving values', async () => {
    const results = await connection.transaction((pipeline: any) => {
      pipeline.incrby('counter', 3);
      pipeline.get('counter');
    });

    expect(results).toEqual([
      [null, 3],
      [null, '3'],
    ]);

    expect(client.commandNames()).toEqual(['multi', 'incrby', 'get', 'multi.exec']);

    const event = events.events.filter((event) => event instanceof CommandExecuted).at(-1) as CommandExecuted;
    expect(event.command).toBe('transaction');
  });

  it('multi() without a callback opens the transaction handle', async () => {
    const handle = await connection.multi();
    handle.set('k', 'v');

    expect(await handle.exec()).toEqual([[null, 'OK']]);
  });
});

describe('Connection Lua evaluation', () => {
  let connection: any;

  beforeEach(() => {
    connection = setup();
  });

  it('delegates eval to the client with the raw script and returns its value', async () => {
    const result = await connection.eval('return ARGV[1]', 0, 'hello');

    expect(result).toBe('EVAL_RESULT');
    expect(client.calls.at(-1)).toEqual({
      command: 'eval',
      args: ['return ARGV[1]', 0, 'hello'],
    });
  });

  it('delegates evalsha and script', async () => {
    expect(await connection.script('load', 'return 1')).toBe('sha-of-script');
    expect(await connection.evalsha('sha-of-script', 0)).toBe('EVALSHA_RESULT');
  });
});

describe('Connection pub/sub', () => {
  let connection: any;

  beforeEach(() => {
    connection = setup();
  });

  it('subscribes on a dedicated client and delivers messages', async () => {
    const received: Array<[string, string]> = [];

    await connection.subscribe('orders.created', (channel: string, message: string) => {
      received.push([channel, message]);
    });

    expect(client.duplicateCount).toBe(1);
    // The shared command client never enters subscribe mode.
    expect(client.commandNames()).not.toContain('subscribe');

    await connection.publish('orders.created', 'payload');

    expect(received).toEqual([['orders.created', 'payload']]);
  });

  it('supports pattern subscriptions and multiple channels', async () => {
    const hits: string[] = [];

    await connection.subscribe(['a', 'b'], (channel: string) => hits.push(`message:${channel}`));
    await connection.psubscribe('news.*', (pattern: string, channel: string) =>
      hits.push(`pmessage:${pattern}:${channel}`)
    );

    await connection.publish('a', '1');
    await connection.publish('news.tech', '2');

    expect(hits).toEqual(['message:a', 'pmessage:news.*:news.tech']);
  });

  it('unsubscribe() stops delivery', async () => {
    const hits: string[] = [];
    await connection.subscribe('alerts', (channel: string) => hits.push(channel));

    await connection.unsubscribe('alerts');
    await connection.publish('alerts', 'too-late');

    expect(hits).toEqual([]);
  });

  it('closeSubscribers() disconnects subscriber clients, not the main one', async () => {
    await connection.subscribe('orders', () => {});
    const subscriber = await connection.subscriber();

    await connection.closeSubscribers();

    expect(subscriber.closed).toBe(true);
    expect(client.closed).toBe(false);
    expect(client.quitCount).toBe(0);

    // A fresh subscriber is created when pub/sub is used again.
    await connection.subscribe('orders', () => {});
    expect(client.duplicateCount).toBe(2);
  });

  it('disconnect() closes subscriber connections too', async () => {
    await connection.subscribe('orders', () => {});
    await connection.disconnect();

    expect(client.quitCount).toBe(1);
    // Reconnect happens lazily on the next command.
    expect(await connection.ping()).toBe('PONG');
  });
});

describe('Connection lost-classification and retries', () => {
  it('retries idempotent commands once on a rebuilt client', async () => {
    const events = new RecordingDispatcher();
    const first = new FakeRedisClient();
    const second = new FakeRedisClient();
    second.strings.set('key', 'from-rebuilt');

    let builds = 0;
    const manager = new RedisManager(
      { connections: { default: {} } },
      {
        dispatcher: events as any,
        clientFactory: () => (builds++ === 0 ? first : second),
      }
    );

    const connection = manager.connection();

    first.dropNextConnection();
    const value = await connection.get('key');

    expect(value).toBe('from-rebuilt');
    expect(first.quitCount).toBe(1);
    expect(manager.getEventDispatcher()).toBe(events);

    const kinds = events.events.map((event) => event.constructor.name);
    expect(kinds).toEqual(['CommandFailed', 'CommandExecuted']);
  });

  it('does not replay commands that are not safe to run twice', async () => {
    const events = new RecordingDispatcher();
    const failing = new FakeRedisClient();
    let builds = 0;

    const manager = new RedisManager(
      { connections: { default: {} } },
      {
        dispatcher: events as any,
        clientFactory: () => {
          builds++;
          const client = builds === 1 ? failing : new FakeRedisClient();
          return client;
        },
      }
    );

    const connection = manager.connection();

    // SET with options is not replayable (the TTL would restart).
    failing.failNextWith(new Error('Connection reset by peer'));

    await expect(connection.set('key', 'value', 'EX', 10)).rejects.toThrow('Connection reset by peer');
    expect(builds).toBe(1);
  });

  it('surfaces non-connection errors without retrying', async () => {
    const connection = setup();

    client.failNextWith(new Error('WRONGTYPE Operation against a key holding the wrong kind of value'));

    await expect(connection.get('key')).rejects.toThrow('WRONGTYPE');
    expect(events.events.filter((event) => event instanceof CommandFailed)).toHaveLength(1);
    expect(events.events.filter((event) => event instanceof CommandExecuted)).toHaveLength(0);
  });

  it('classifies connection-lost errors consistently for callers', () => {
    for (const message of [
      'Connection is closed.',
      'Connection reset by peer',
      'Socket hang up',
      "READONLY You can't write against a read only replica",
      'CLUSTERDOWN The cluster is down',
    ]) {
      expect(causedByLostConnection(new Error(message))).toBe(true);
    }

    expect(causedByLostConnection(new Error('WRONGTYPE bad type'))).toBe(false);
    expect(causedByLostConnection({ code: 'ECONNREFUSED' })).toBe(true);
    expect(causedByLostConnection(undefined)).toBe(false);
  });

  it.skipIf(ioredisInstalled)('surfaces the actionable ioredis error and reports CommandFailed', async () => {
    const recorder = new RecordingDispatcher();
    const manager = new RedisManager(
      { connections: { live: { host: '127.0.0.1' } } },
      {
        dispatcher: recorder as any,
      }
    );

    await expect(manager.connection('live').get('key')).rejects.toThrow(/ioredis/);
    expect(recorder.events[0]).toBeInstanceOf(CommandFailed);
    expect((recorder.events[0] as CommandFailed).command).toBe('get');
    expect((recorder.events[0] as CommandFailed).connectionName).toBe('live');
  });

  it('keeps RedisException subclasses actionable', () => {
    const error = new RedisException('boom');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('RedisException');
  });
});
