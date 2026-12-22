/**
 * Connection
 *
 * Abstract base for the shared Redis connection wrappers. A connection
 * keeps one lazily-created client and hands out a JavaScript Proxy as its
 * public surface: any Redis command not implemented here (`get`, `set`,
 * `hget`, `lpush`, ...) is forwarded to the underlying client around a
 * CommandExecuted event, mirroring the PHP __call behaviour of
 * Illuminate\Redis\Connections\Connection. Individual Redis commands are
 * never reimplemented in this layer.
 *
 * Extras provided on top of raw command forwarding:
 *
 * - timing + event dispatch (CommandExecuted / CommandFailed) with bounded,
 *   credential-safe parameters,
 * - pipelines, transactions, and Lua evaluation delegating to the client,
 * - pub/sub through dedicated subscriber clients with explicit cleanup,
 * - lost-connection detection so idempotent commands can be retried once
 *   against a rebuilt client (Laravel's DetectsLostConnections flow).
 */

import type { RedisEventDispatcher } from '@/Redis/Contracts/EventDispatcher';
import type {
  RedisCommandClient,
  RedisConnection,
  RedisConnectionConfig,
  RedisMessageListener,
  RedisPatternListener,
} from '@/Redis/Contracts/RedisConnection';
import { CommandExecuted } from '@/Redis/Events/CommandExecuted';
import { CommandFailed } from '@/Redis/Events/CommandFailed';
import { RedisException } from '@/Redis/Exceptions/RedisException';
import {
  collectSecrets,
  sanitizeCommandParameters,
  type CommandEventOptions,
  type SanitizeOptions,
} from '@/Redis/Support/commandEvents';
import { causedByLostConnection, isRetryableRedisCommand } from '@/Redis/Support/lostConnections';

export interface ConnectionOptions extends CommandEventOptions {
  /** Event dispatcher receiving CommandExecuted/CommandFailed */
  dispatcher?: RedisEventDispatcher | null;
  /** Fire command events (default true when a dispatcher is present) */
  eventsEnabled?: boolean;
  /**
   * Whether disconnecting and re-running createClient() yields a working
   * replacement client. False for connections wrapping a fixed client
   * instance, where retrying onto the same dead client is pointless.
   */
  reconnectable?: boolean;
}

/**
 * Properties that must never be treated as Redis commands by the proxy.
 */
const NOT_COMMANDS = new Set(['then', 'catch', 'finally', 'asymmetricMatch', 'inspect', 'nodeType', 'toJSON']);

/** Commands whose parameters are channel identifiers rather than payloads */
const KEY_LIST_COMMANDS = new Set(['subscribe', 'psubscribe', 'unsubscribe', 'punsubscribe', 'ssubscribe']);

interface TrackedListener {
  client: RedisCommandClient;
  event: string;
  handler: (...args: any[]) => void;
  channels: string[];
  pattern?: boolean;
}

/**
 * Build the dynamic-command surface for a connection: any string property
 * not implemented by the connection object itself is forwarded to its
 * command() method, mirroring Laravel's __call-based Redis command
 * exposure. Promise-introspection keys are ignored so connections stay
 * awaitable without being mistaken for commands.
 */
export function createConnectionProxy<T extends object>(connection: T): T {
  return new Proxy(connection, {
    get: (target, property, receiver) => {
      if (typeof property !== 'string' || property in target) {
        return Reflect.get(target, property, receiver);
      }

      if (NOT_COMMANDS.has(property)) {
        return undefined;
      }

      return (...args: any[]) => (target as any).command(property, ...args);
    },
  });
}

export abstract class Connection {
  protected config: RedisConnectionConfig;
  protected connectionName: string;
  protected events: RedisEventDispatcher | null;
  protected eventsEnabled: boolean;
  protected reconnectable: boolean;
  protected eventOptions: SanitizeOptions;

  protected clientPromise: Promise<RedisCommandClient> | null = null;
  protected subscriberClients: RedisCommandClient[] = [];
  protected sharedSubscriber: RedisCommandClient | null = null;
  protected sharedSubscriberPromise: Promise<RedisCommandClient> | null = null;
  protected listeners: TrackedListener[] = [];
  protected channelSubscriptions: Set<string> = new Set();
  protected patternSubscriptions: Set<string> = new Set();

  private proxyInstance: RedisConnection | null = null;

  constructor(config: RedisConnectionConfig = {}, name: string = 'default', options: ConnectionOptions = {}) {
    this.config = config ?? {};
    this.connectionName = name;
    this.events = options.dispatcher ?? null;
    this.eventsEnabled = options.eventsEnabled ?? this.events !== null;
    this.reconnectable = options.reconnectable ?? true;

    this.eventOptions = {
      includePayloads: options.includePayloads ?? this.config.include_payload_values ?? false,
      maxParameters: options.maxParameters ?? 5,
      maxParameterLength: options.maxParameterLength ?? 64,
      secrets: collectSecrets(this.config),
    };
  }

  /**
   * Build the underlying client for this connection. Implementations must
   * not be invoked until a command actually runs (lazy resolution).
   */
  protected abstract createClient(): Promise<RedisCommandClient>;

  /**
   * The proxied public surface: methods declared here plus any Redis
   * command forwarded to the underlying client.
   */
  proxy(): RedisConnection {
    if (!this.proxyInstance) {
      this.proxyInstance = createConnectionProxy(this as unknown as RedisConnection);
    }

    return this.proxyInstance;
  }

  // --- Identity & configuration ---

  getName(): string {
    return this.connectionName;
  }

  setName(name: string): this {
    this.connectionName = name;

    return this;
  }

  getConfig(): RedisConnectionConfig {
    return this.config;
  }

  isCluster(): boolean {
    return false;
  }

  // --- Event wiring ---

  setEventDispatcher(dispatcher: RedisEventDispatcher | null): this {
    this.events = dispatcher;
    this.eventsEnabled = dispatcher !== null;

    return this;
  }

  unsetEventDispatcher(): this {
    this.events = null;

    return this;
  }

  getEventDispatcher(): RedisEventDispatcher | null {
    return this.events;
  }

  enableEvents(): this {
    this.eventsEnabled = true;

    return this;
  }

  disableEvents(): this {
    this.eventsEnabled = false;

    return this;
  }

  /**
   * The bounded, credential-safe parameter list attached to command events.
   *
   * Laravel: Connection::parseParametersForEvent()
   */
  parseParametersForEvent(command: string, parameters: any[]): any[] {
    const options = KEY_LIST_COMMANDS.has(command.toLowerCase())
      ? { ...this.eventOptions, includePayloads: true }
      : this.eventOptions;

    return sanitizeCommandParameters(command, parameters, options);
  }

  // --- Commands ---

  /**
   * Resolve the underlying client, creating it on first use (and after a
   * disconnect/rebuild).
   */
  client(): Promise<RedisCommandClient> {
    if (!this.clientPromise) {
      const creating = Promise.resolve().then(() => this.createClient());

      this.clientPromise = creating;

      creating.catch(() => {
        // Failed creations are not cached; the next command retries.
        if (this.clientPromise === creating) {
          this.clientPromise = null;
        }
      });
    }

    return this.clientPromise;
  }

  /**
   * Run one Redis command against the underlying client, dispatching the
   * command events and retrying idempotent commands once onto a rebuilt
   * connection when the link was lost.
   *
   * Laravel: Connection::command() / PhpRedisConnection::command()
   */
  async command<T = any>(method: string, ...parameters: any[]): Promise<T> {
    const attempts = this.retryBudget(method, parameters) + 1;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const start = performance.now();
      let client: RedisCommandClient;

      try {
        client = await this.client();
      } catch (error) {
        await this.fireCommandFailed(method, parameters, error);

        throw error;
      }

      const handler = (client as Record<string, unknown>)[method];

      if (typeof handler !== 'function') {
        const error = new RedisException(
          `Redis command [${method}] is not supported by the client of connection [${this.getName()}].`
        );

        await this.fireCommandFailed(method, parameters, error);

        throw error;
      }

      let result: T;

      try {
        result = (await handler.apply(client, parameters)) as T;
      } catch (error) {
        await this.fireCommandFailed(method, parameters, error);

        if (attempt + 1 < attempts && causedByLostConnection(error)) {
          await this.rebuildClient();
          continue;
        }

        throw error;
      }

      await this.fireCommandExecuted(method, parameters, this.elapsedSince(start));

      return result;
    }

    // Unreachable: every loop either returns a result or throws.
    throw new RedisException(`Redis command [${method}] exhausted its retries.`);
  }

  // --- Pipelines & transactions ---

  /**
   * Queue commands on a pipeline. Without a callback the raw pipeline is
   * returned for fluent use; with one, the commands run and exec() results
   * come back unchanged.
   */
  async pipeline(callback?: (pipeline: any) => any): Promise<any> {
    return this.runBatch('pipeline', callback);
  }

  /**
   * Alias of pipeline() opening ioredis' MULTI queue, mirroring
   * Laravel's transaction() using client()->multi().
   */
  async transaction(callback?: (pipeline: any) => any): Promise<any> {
    return this.runBatch('transaction', callback);
  }

  /**
   * Laravel uses multi() for the raw queueing handle; kept as an alias of
   * transaction() so both spellings work with or without a callback.
   */
  async multi(callback?: (pipeline: any) => any): Promise<any> {
    return callback === undefined ? this.runBatch('transaction') : this.transaction(callback);
  }

  // --- Lua ---

  eval(script: string, numberOfKeys: number, ...args: any[]): Promise<any> {
    return this.command('eval', script, numberOfKeys, ...args);
  }

  evalsha(sha: string, numberOfKeys: number, ...args: any[]): Promise<any> {
    return this.command('evalsha', sha, numberOfKeys, ...args);
  }

  script(...args: any[]): Promise<any> {
    return this.command('script', ...args);
  }

  /**
   * Send a raw command array (ioredis call()).
   */
  async executeRaw(...parameters: any[]): Promise<any> {
    return this.command('call', ...parameters);
  }

  // --- Pub/sub ---

  publish(channel: string, message: string): Promise<any> {
    return this.command('publish', channel, message);
  }

  /**
   * The dedicated subscriber client, duplicated from the main connection
   * on first use and reused afterwards. ioredis blocks a client once it
   * subscribes, so subscriptions never run on the shared command client.
   */
  async subscriber(): Promise<RedisCommandClient> {
    if (!this.sharedSubscriber) {
      if (!this.sharedSubscriberPromise) {
        this.sharedSubscriberPromise = this.duplicateClient().then((client) => {
          this.sharedSubscriber = client;
          this.sharedSubscriberPromise = null;

          return client;
        });

        this.sharedSubscriberPromise.catch(() => {
          this.sharedSubscriberPromise = null;
        });
      }

      return this.sharedSubscriberPromise;
    }

    return this.sharedSubscriber;
  }

  /**
   * Listen for messages on exact channels via the subscriber client.
   */
  async subscribe(channels: string | string[], listener: RedisMessageListener): Promise<void> {
    const names = Array.isArray(channels) ? channels : [channels];
    const client = await this.subscriber();
    const start = performance.now();

    this.attachEventListener(client, 'message', names, (...args: any[]) => listener(args[0], args[1]), false);

    if (typeof client.subscribe === 'function') {
      await client.subscribe(...names);
    }

    names.forEach((channel) => this.channelSubscriptions.add(channel));

    await this.fireCommandExecuted('subscribe', names, this.elapsedSince(start));
  }

  /**
   * Listen for messages on glob patterns via the subscriber client.
   */
  async psubscribe(patterns: string | string[], listener: RedisPatternListener): Promise<void> {
    const globs = Array.isArray(patterns) ? patterns : [patterns];
    const client = await this.subscriber();
    const start = performance.now();

    this.attachEventListener(client, 'pmessage', globs, (...args: any[]) => listener(args[0], args[1], args[2]), true);

    if (typeof client.psubscribe === 'function') {
      await client.psubscribe(...globs);
    }

    globs.forEach((pattern) => this.patternSubscriptions.add(pattern));

    await this.fireCommandExecuted('psubscribe', globs, this.elapsedSince(start));
  }

  /**
   * Stop listening on exact channels (every channel when omitted).
   */
  async unsubscribe(...channels: string[]): Promise<void> {
    if (!this.sharedSubscriber) {
      return;
    }

    const client = this.sharedSubscriber;

    if (typeof client.unsubscribe === 'function') {
      await client.unsubscribe(...channels);
    }

    this.forgetSubscriptions(channels, this.channelSubscriptions);

    await this.fireCommandExecuted('unsubscribe', channels, 0);
  }

  /**
   * Stop listening on patterns (every pattern when omitted).
   */
  async punsubscribe(...patterns: string[]): Promise<void> {
    if (!this.sharedSubscriber) {
      return;
    }

    const client = this.sharedSubscriber;

    if (typeof client.punsubscribe === 'function') {
      await client.punsubscribe(...patterns);
    }

    this.forgetSubscriptions(patterns, this.patternSubscriptions);

    await this.fireCommandExecuted('punsubscribe', patterns, 0);
  }

  /**
   * Disconnect every subscriber client created through this connection and
   * drop all pub/sub listeners.
   */
  async closeSubscribers(): Promise<void> {
    for (const tracked of this.listeners.splice(0)) {
      this.detachEventListener(tracked);
    }

    const clients = new Set(
      [this.sharedSubscriber, ...this.subscriberClients].filter(
        (client): client is RedisCommandClient => client !== null
      )
    );

    this.sharedSubscriber = null;
    this.sharedSubscriberPromise = null;
    this.subscriberClients = [];
    this.channelSubscriptions.clear();
    this.patternSubscriptions.clear();

    for (const client of clients) {
      try {
        await this.closeClient(client);
      } catch {
        // Subscriber teardown is best effort; a dead subscriber is expected.
      }
    }
  }

  // --- Lifecycle ---

  /**
   * Close the connection (and every subscriber). Commands issued afterwards
   * reconnect through a fresh client.
   */
  async disconnect(): Promise<void> {
    await this.closeSubscribers();

    const pending = this.clientPromise;
    this.clientPromise = null;

    if (!pending) {
      return;
    }

    try {
      await this.closeClient(await pending);
    } catch {
      // The connection is being discarded; nothing left to report.
    }
  }

  // --- Internals ---

  /**
   * Extra retry attempts beyond the guaranteed one on a lost connection.
   */
  protected retryBudget(method: string, parameters: any[]): number {
    if (!this.reconnectable) {
      return 0;
    }

    const configured = Number(this.config.command_retries ?? 0);

    return Math.max(isRetryableRedisCommand(method, parameters) ? 1 : 0, Number.isFinite(configured) ? configured : 0);
  }

  /**
   * Discard the dead client so the next command builds a replacement.
   */
  protected async rebuildClient(): Promise<void> {
    const pending = this.clientPromise;
    this.clientPromise = null;

    if (!pending) {
      return;
    }

    try {
      await this.closeClient(await pending);
    } catch {
      // Best effort: the client we are dropping is the one that broke.
    }
  }

  /**
   * Resolve a duplicated client for blocking pub/sub work. Cluster
   * connections reject this (their subscriber support throws).
   */
  protected async duplicateClient(): Promise<RedisCommandClient> {
    const base = await this.client();

    if (typeof base.duplicate !== 'function') {
      throw new RedisException(
        `Redis connection [${this.getName()}] does not support subscriber connections: the underlying client has no duplicate() method.`
      );
    }

    // Some client libraries expose duplicate() as an async factory.
    const duplicated = base.duplicate() as RedisCommandClient | Promise<RedisCommandClient>;
    const client = (await duplicated) as RedisCommandClient;

    this.subscriberClients.push(client);

    return client;
  }

  protected attachEventListener(
    client: RedisCommandClient,
    event: string,
    channels: string[],
    handler: (...args: any[]) => void,
    pattern: boolean
  ): void {
    if (typeof client.on !== 'function') {
      throw new RedisException(
        `Redis connection [${this.getName()}] cannot subscribe: the client does not emit "${event}" events.`
      );
    }

    client.on(event, handler);
    this.listeners.push({ client, event, handler, channels, pattern });
  }

  protected detachEventListener(tracked: TrackedListener): void {
    if (typeof tracked.client.off === 'function') {
      tracked.client.off(tracked.event, tracked.handler);
    }
  }

  protected forgetSubscriptions(names: string[], registry: Set<string>): void {
    if (names.length === 0) {
      registry.clear();
      return;
    }

    names.forEach((name) => registry.delete(name));
  }

  protected elapsedSince(start: number): number {
    return Math.round((performance.now() - start) * 100) / 100;
  }

  protected async fireCommandExecuted(command: string, parameters: any[], time: number): Promise<void> {
    if (!this.events || !this.eventsEnabled) {
      return;
    }

    await this.events.dispatch(
      new CommandExecuted(command, this.parseParametersForEvent(command, parameters), time, this.proxy())
    );
  }

  protected async fireCommandFailed(command: string, parameters: any[], exception: unknown): Promise<void> {
    if (!this.events || !this.eventsEnabled) {
      return;
    }

    await this.events.dispatch(
      new CommandFailed(command, this.parseParametersForEvent(command, parameters), exception, this.proxy())
    );
  }

  /**
   * Quit when possible, fall back to a hard disconnect.
   */
  protected async closeClient(client: RedisCommandClient): Promise<void> {
    if (typeof client.quit === 'function') {
      await client.quit();
      return;
    }

    if (typeof client.disconnect === 'function') {
      client.disconnect();
    }
  }

  /**
   * Shared pipeline/transaction runner: queueing returns the raw handle,
   * the callback form executes and returns the client's exec() reply
   * unchanged.
   */
  private async runBatch(kind: 'pipeline' | 'transaction', callback?: (batch: any) => any): Promise<any> {
    const client = await this.client();
    const opener = kind === 'pipeline' ? client.pipeline : client.multi;

    if (typeof opener !== 'function') {
      throw new RedisException(
        `Redis connection [${this.getName()}] does not support ${kind}s: the underlying client has no ${
          kind === 'pipeline' ? 'pipeline' : 'multi'
        }() method.`
      );
    }

    const batch = opener.call(client);

    if (callback === undefined) {
      return batch;
    }

    const start = performance.now();

    try {
      await callback(batch);
      const results = await batch.exec();

      await this.fireCommandExecuted(kind, [this.queuedCommandCount(batch)], this.elapsedSince(start));

      return results;
    } catch (error) {
      await this.fireCommandFailed(kind, [], error);

      try {
        await batch.discard?.();
      } catch {
        // Discarding a half-built pipeline is best effort.
      }

      throw error;
    }
  }

  private queuedCommandCount(batch: any): number {
    return Array.isArray(batch?.commands) ? batch.commands.length : 0;
  }
}
