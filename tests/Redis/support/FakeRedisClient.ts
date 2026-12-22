/**
 * General-purpose in-memory ioredis double for the shared Redis module
 *
 * Unlike the cache/queue-specific doubles (which emulate feature Lua
 * scripts), this fake models the *client mechanics* the connection layer
 * relies on: command recording, pipelines/transactions, duplicate() for
 * pub/sub, quit/disconnect accounting, a closable state that raises
 * ioredis-style "Connection is closed." errors, and an injectable failure
 * to exercise lost-connection handling. No Redis server and no ioredis
 * package are involved.
 */

import { EventEmitter } from 'events';

export interface RecordedCall {
  command: string;
  args: any[];
}

const clientCounter = 0;

export class FakeRedisClient extends EventEmitter {
  strings: Map<string, string> = new Map();
  lists: Map<string, string[]> = new Map();
  hashes: Map<string, Map<string, string>> = new Map();
  calls: RecordedCall[] = [];
  quitCount = 0;
  disconnectCount = 0;
  duplicateCount = 0;
  closed = false;

  /** Options this client was constructed with (captured by test factories) */
  options: Record<string, any>;
  /** Pub/sub hub shared across duplicates */
  bus: EventEmitter;
  /** Channel/pattern subscriptions for this (subscriber) client */
  channels: Set<string> = new Set();
  patterns: Set<string> = new Set();

  /** When set, the next recorded command throws this error once */
  failure: Error | null = null;

  constructor(options: Record<string, any> = {}, bus?: EventEmitter) {
    super();
    this.options = options;
    this.bus = bus ?? new EventEmitter();
    this.setMaxListeners(50);
  }

  /** Make the next command reject with a lost-connection style error */
  dropNextConnection(): void {
    this.failure = Object.assign(new Error('Connection is closed.'), { name: 'ClosedError' });
  }

  /** Make the next command reject with an arbitrary error */
  failNextWith(error: Error): void {
    this.failure = error;
  }

  // --- Strings ---

  async get(key: string): Promise<string | null> {
    this.record('get', [key]);

    return this.strings.get(key) ?? null;
  }

  async set(key: string, value: string, ...args: any[]): Promise<'OK'> {
    this.record('set', [key, value, ...args]);
    this.strings.set(key, String(value));

    return 'OK';
  }

  async incrby(key: string, amount: number): Promise<number> {
    this.record('incrby', [key, amount]);
    const next = Number(this.strings.get(key) ?? '0') + amount;
    this.strings.set(key, String(next));

    return next;
  }

  // --- Lists & hashes (enough for queue dispatch round trips) ---

  async lpush(key: string, ...values: string[]): Promise<number> {
    this.record('lpush', [key, ...values]);
    const list = this.lists.get(key) ?? [];

    for (const value of values) {
      list.unshift(value);
    }

    this.lists.set(key, list);

    return list.length;
  }

  async llen(key: string): Promise<number> {
    this.record('llen', [key]);

    return this.lists.get(key)?.length ?? 0;
  }

  async hset(key: string, field: string, value: string): Promise<number> {
    this.record('hset', [key, field, value]);
    const hash = this.hashes.get(key) ?? new Map();
    const isNew = !hash.has(field);
    hash.set(field, value);
    this.hashes.set(key, hash);

    return isNew ? 1 : 0;
  }

  async hget(key: string, field: string): Promise<string | null> {
    this.record('hget', [key, field]);

    return this.hashes.get(key)?.get(field) ?? null;
  }

  async del(...keys: string[]): Promise<number> {
    this.record('del', keys);
    let removed = 0;

    for (const key of keys) {
      if (this.strings.delete(key)) removed++;
    }

    return removed;
  }

  async exists(...keys: string[]): Promise<number> {
    this.record('exists', keys);

    return keys.filter((key) => this.strings.has(key)).length;
  }

  async mget(...keys: string[]): Promise<(string | null)[]> {
    this.record('mget', keys);

    return keys.map((key) => this.strings.get(key) ?? null);
  }

  async mset(...pairs: string[]): Promise<'OK'> {
    this.record('mset', pairs);

    for (let index = 0; index < pairs.length; index += 2) {
      this.strings.set(pairs[index], pairs[index + 1]);
    }

    return 'OK';
  }

  async expire(key: string, seconds: number): Promise<number> {
    this.record('expire', [key, seconds]);

    return this.strings.has(key) ? 1 : 0;
  }

  async persist(key: string): Promise<number> {
    this.record('persist', [key]);

    return this.strings.has(key) ? 1 : 0;
  }

  async scan(cursor: string, ...args: any[]): Promise<[string, string[]]> {
    this.record('scan', [cursor, ...args]);
    let pattern = '*';

    for (let index = 0; index < args.length; index++) {
      if (String(args[index]).toUpperCase() === 'MATCH') {
        pattern = String(args[index + 1]);
      }
    }

    const matcher = new RegExp(
      `^${pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.')}$`
    );

    return ['0', Array.from(this.strings.keys()).filter((key) => matcher.test(key))];
  }

  async ttl(key: string): Promise<number> {
    this.record('ttl', [key]);

    return this.strings.has(key) ? -1 : -2;
  }

  async auth(...args: any[]): Promise<'OK'> {
    this.record('auth', args);

    return 'OK';
  }

  async ping(): Promise<'PONG'> {
    this.record('ping', []);

    return 'PONG';
  }

  // --- Scripts ---

  async eval(script: string, numKeys: number, ...args: any[]): Promise<any> {
    this.record('eval', [script, numKeys, ...args]);

    return 'EVAL_RESULT';
  }

  async evalsha(sha: string, numKeys: number, ...args: any[]): Promise<any> {
    this.record('evalsha', [sha, numKeys, ...args]);

    return 'EVALSHA_RESULT';
  }

  async script(...args: any[]): Promise<any> {
    this.record('script', args);

    return args[0] === 'load' ? 'sha-of-script' : 'OK';
  }

  // --- Pipelines & transactions ---

  pipeline(): any {
    this.record('pipeline', []);

    return this.createBatch('pipeline');
  }

  multi(): any {
    this.record('multi', []);

    return this.createBatch('multi');
  }

  // --- Pub/sub ---

  async publish(channel: string, message: string): Promise<number> {
    this.record('publish', [channel, message]);
    this.deliver(channel, message);

    return 1;
  }

  async subscribe(...channels: string[]): Promise<number> {
    this.record('subscribe', channels);
    channels.forEach((channel) => this.channels.add(channel));
    this.ensureMessageForwarding();

    return this.channels.size;
  }

  async psubscribe(...patterns: string[]): Promise<number> {
    this.record('psubscribe', patterns);
    patterns.forEach((pattern) => this.patterns.add(pattern));
    this.ensureMessageForwarding();

    return this.patterns.size;
  }

  async unsubscribe(...channels: string[]): Promise<number> {
    this.record('unsubscribe', channels);

    if (channels.length === 0) {
      this.channels.clear();
    } else {
      channels.forEach((channel) => this.channels.delete(channel));
    }

    return this.channels.size;
  }

  async punsubscribe(...patterns: string[]): Promise<number> {
    this.record('punsubscribe', patterns);

    if (patterns.length === 0) {
      this.patterns.clear();
    } else {
      patterns.forEach((pattern) => this.patterns.delete(pattern));
    }

    return this.patterns.size;
  }

  duplicate(): FakeRedisClient {
    this.duplicateCount++;

    return new FakeRedisClient(this.options, this.bus);
  }

  // --- Lifecycle ---

  async quit(): Promise<'OK'> {
    this.record('quit', []);
    this.quitCount++;
    this.closed = true;

    return 'OK';
  }

  disconnect(): void {
    this.disconnectCount++;
    this.closed = true;
  }

  // --- Inspection helpers for tests ---

  commandNames(): string[] {
    return this.calls.map((call) => call.command);
  }

  // --- Internals ---

  protected record(command: string, args: any[]): void {
    if (this.failure) {
      const failure = this.failure;
      this.failure = null;
      throw failure;
    }

    if (this.closed) {
      throw new Error('Connection is closed.');
    }

    this.calls.push({ command, args });
  }

  /** Deliver a published message to every subscribed duplicate on the bus */
  protected deliver(channel: string, message: string): void {
    this.bus.emit('published', channel, message);
  }

  private forwardingWired = false;

  protected ensureMessageForwarding(): void {
    if (this.forwardingWired) {
      return;
    }

    this.forwardingWired = true;

    this.bus.on('published', (channel: string, message: string) => {
      if (this.channels.has(channel)) {
        this.emit('message', channel, message);
      }

      for (const pattern of this.patterns) {
        if (globMatches(pattern, channel)) {
          this.emit('pmessage', pattern, channel, message);
        }
      }
    });
  }

  private createBatch(kind: 'pipeline' | 'multi'): any {
    const client = this;

    const batch: any = {
      commands: [] as RecordedCall[],
      exec: async () => {
        const results: Promise<[unknown, unknown]>[] = batch.commands.map((call: RecordedCall) => {
          const method = (client as any)[call.command];

          if (typeof method !== 'function') {
            return Promise.resolve<[unknown, unknown]>([new Error(`Unknown command ${call.command}`), null]);
          }

          return Promise.resolve(method.apply(client, call.args)).then<[unknown, unknown], [unknown, unknown]>(
            (value: any) => [null, value],
            (error: Error) => [error, null]
          );
        });

        const settled = await Promise.all(results);
        client.record(kind === 'pipeline' ? 'pipeline.exec' : 'multi.exec', []);

        return settled;
      },
      discard: async () => 'OK',
    };

    const proxy: any = new Proxy(batch, {
      get(target, prop) {
        if (typeof prop !== 'string' || prop in target) {
          return (target as any)[prop];
        }

        // Not a promise: awaiting the raw handle must not queue a command.
        if (prop === 'then') {
          return undefined;
        }

        return (...args: any[]) => {
          target.commands.push({ command: prop, args });

          return proxy;
        };
      },
    });

    return proxy;
  }
}

/** Minimal glob matching for psubscribe patterns */
function globMatches(pattern: string, value: string): boolean {
  const source = pattern
    .split('')
    .map((char) => {
      if (char === '*') return '.*';
      if (char === '?') return '.';
      return char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');

  return new RegExp(`^${source}$`).test(value);
}

/**
 * Build manager options whose client factories hand out FakeRedisClients
 * keyed by connection name, recording every construction so tests can
 * assert on lazy creation and option mapping. A live client is reused for
 * its connection name; once closed (quit/disconnect) the factory mints a
 * fresh one, mirroring reconnect-on-demand behaviour.
 */
export function fakeClientFactories(): {
  clients: Map<string, FakeRedisClient>;
  created: Array<{ name: string; options: Record<string, any> }>;
  clientFactory: (options: Record<string, any>, config: Record<string, any>, name: string) => FakeRedisClient;
} {
  const clients = new Map<string, FakeRedisClient>();
  const created: Array<{ name: string; options: Record<string, any> }> = [];

  return {
    clients,
    created,
    clientFactory(options, _config, name) {
      const existing = clients.get(name);

      if (existing && !existing.closed) {
        return existing;
      }

      const client = new FakeRedisClient(options);
      clients.set(name, client);
      created.push({ name, options });

      return client;
    },
  };
}
