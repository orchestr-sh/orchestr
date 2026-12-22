/**
 * RedisManager
 *
 * The shared Redis service. Every Redis-backed feature resolves its client
 * through this manager, so cache, queues, sessions, broadcasting, locks,
 * and rate limiters can name the same connection and reuse the same
 * client instead of each owning its own.
 *
 * Follows Illuminate\Redis\RedisManager: connections come from the
 * `database.redis` configuration (named blocks at the root, an optional
 * `connections` map, and `clusters`), resolution is lazy and cached,
 * `extend()` registers custom connection drivers, `purge()` drops a
 * resolved connection, and `disconnect()` closes one. Redis commands are
 * proxied by the connection objects; the manager never implements them.
 *
 * @example
 * ```typescript
 * const manager = new RedisManager({
 *   default: 'default',
 *   default_connection: { host: '127.0.0.1', port: 6379 },
 *   cache: { host: '127.0.0.1', database: 1 },
 * });
 *
 * const cache = manager.connection('cache');
 * await cache.set('key', 'value');
 * ```
 */

import type { RedisEventDispatcher } from '@/Redis/Contracts/EventDispatcher';
import type {
  RedisClusterNode,
  RedisConnection,
  RedisConnectionConfig,
  RedisConnectionResolver,
} from '@/Redis/Contracts/RedisConnection';
import type { IoRedisClientFactory, IoRedisClusterFactory } from '@/Redis/Support/ioRedisClient';
import { createConnectionProxy } from '@/Redis/Connections/Connection';
import { IoRedisConnector } from '@/Redis/Connectors/IoRedisConnector';
import { RedisException } from '@/Redis/Exceptions/RedisException';
import { UnsupportedRedisClientException } from '@/Redis/Exceptions/UnsupportedRedisClientException';

/**
 * The full `database.redis` configuration block. Connection configs are
 * keyed either Laravel-style at the root (`database.redis.cache`) or under
 * a `connections` map; Laravel spells the database `database`, ioredis
 * spells it `db`, and both are accepted.
 */
export interface RedisConfig {
  /** Name used when no connection is requested */
  default?: string;
  /** Client driver for connections without their own `client` */
  client?: string;
  /** Values merged under every connection (Laravel's options block) */
  options?: {
    /** Key prefix applied to every connection without its own prefix */
    prefix?: string;
    /** Extra client options, optionally keyed per connection name */
    parameters?: Record<string, any>;
  };
  /** Named connections (repository style, next to `default`/`client`) */
  connections?: Record<string, RedisConnectionConfig>;
  /** Cluster definitions: name -> seed nodes (Laravel's clusters block) */
  clusters?: Record<string, RedisClusterNode[] | { nodes?: RedisClusterNode[]; [option: string]: any }>;
  /** Command event behaviour */
  events?: {
    /** Include payload (value) strings in CommandExecuted parameters */
    payload_values?: boolean;
  };
  /** Laravel-style top-level named connections, e.g. `default`, `cache` */
  [connection: string]: any;
}

/**
 * A custom connection driver: builds a connection from its configuration.
 * Laravel: RedisManager::extend() creators.
 */
export type RedisConnectionCreator = (config: RedisConnectionConfig, name: string) => RedisConnection;

export interface RedisManagerOptions {
  /** Override the client driver even before config is read */
  driver?: string;
  /** Dispatcher receiving CommandExecuted events from all connections */
  dispatcher?: RedisEventDispatcher | null;
  /** Custom standalone client factory (never loads ioredis) */
  clientFactory?: IoRedisClientFactory | null;
  /** Custom cluster factory (never loads ioredis) */
  clusterFactory?: IoRedisClusterFactory | null;
}

/**
 * Configuration keys that name settings rather than connections.
 */
const RESERVED_KEYS = new Set(['default', 'client', 'options', 'connections', 'clusters', 'events']);

/**
 * Laravel's config/database.php redis block, ported to ioredis. The
 * connection sections are left empty here: the service provider fills
 * them from the application configuration or environment.
 */
export const REDIS_DEFAULTS: RedisConfig = {
  default: 'default',
  client: 'ioredis',
  options: {},
  connections: {},
};

export class RedisManager implements RedisConnectionResolver {
  protected config: RedisConfig;
  protected resolved: Map<string, RedisConnection> = new Map();
  protected customCreators: Map<string, RedisConnectionCreator> = new Map();
  protected driver: string;
  protected events: RedisEventDispatcher | null;
  protected eventsEnabled: boolean;
  protected connector: IoRedisConnector;

  constructor(config: RedisConfig = {}, options: RedisManagerOptions = {}) {
    this.config = { ...REDIS_DEFAULTS, ...config };
    this.driver = options.driver ?? (typeof this.config.client === 'string' ? this.config.client : 'ioredis');
    this.events = options.dispatcher ?? null;
    this.eventsEnabled = this.events !== null;

    this.connector = new IoRedisConnector({
      dispatcher: this.events,
      clientFactory: options.clientFactory ?? null,
      clusterFactory: options.clusterFactory ?? null,
      includePayloads: this.config.events?.payload_values,
    });
  }

  /**
   * Get a Redis connection by name (default when omitted). Connections are
   * resolved lazily and reused; a purged/disconnected name resolves a
   * fresh instance on the next call.
   *
   * Laravel: RedisManager::connection()
   */
  connection(name?: string): RedisConnection {
    const connectionName = name || this.getDefaultConnection();
    const cached = this.resolved.get(connectionName);

    if (cached) {
      return cached;
    }

    const created = this.configure(this.resolve(connectionName), connectionName);
    // Built-in connections bring their own proxy; custom drivers get the
    // same dynamic-command surface applied around their object.
    const connection =
      typeof (created as any).proxy === 'function'
        ? ((created as any).proxy() as RedisConnection)
        : createConnectionProxy(created);

    this.resolved.set(connectionName, connection);

    return connection;
  }

  /**
   * Build (without caching) the connection for one configured name.
   *
   * Laravel: RedisManager::resolve()
   */
  resolve(name?: string): RedisConnection {
    const connectionName = name || this.getDefaultConnection();
    const config = this.connectionConfig(connectionName);

    if (!config) {
      throw new RedisException(`Redis connection [${connectionName}] is not configured.`);
    }

    const driver = this.resolveDriver(config);
    const custom = this.customCreators.get(driver);

    if (custom) {
      return custom(config, connectionName);
    }

    if (driver === 'ioredis') {
      return this.isClusterConfig(config)
        ? this.connector.cluster(config, connectionName)
        : this.connector.connect(config, connectionName);
    }

    throw new UnsupportedRedisClientException(driver, ['ioredis', ...Array.from(this.customCreators.keys())]);
  }

  /**
   * All resolved connections, keyed by name - the created handles only,
   * exactly like Laravel's connections().
   */
  connections(): Record<string, RedisConnection> {
    return Object.fromEntries(this.resolved);
  }

  /**
   * Every configured connection name (connections block, Laravel-style
   * root blocks, and clusters).
   */
  connectionNames(): string[] {
    const names = new Set<string>(Object.keys(this.config.connections ?? {}));
    const clusters = this.config.clusters ?? {};

    Object.keys(clusters)
      .filter((key) => key !== 'options')
      .forEach((key) => names.add(key));

    for (const [key, value] of Object.entries(this.config)) {
      if (!RESERVED_KEYS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
        names.add(key);
      }
    }

    if (this.config.default && typeof this.config.default === 'object') {
      names.add('default');
    }

    return Array.from(names);
  }

  /**
   * Register a custom connection driver. Connections whose configuration
   * names this driver (via `client`) resolve through the creator.
   *
   * Laravel: RedisManager::extend()
   */
  extend(driver: string, creator: RedisConnectionCreator): this {
    this.customCreators.set(driver, creator);

    return this;
  }

  /**
   * Forget a resolved connection without closing its client (a caller
   * holding the previous instance keeps working).
   *
   * Laravel: RedisManager::purge()
   */
  purge(name?: string): void {
    this.resolved.delete(name || this.getDefaultConnection());
  }

  /**
   * Close a connection and drop it from the manager. Other named
   * connections are untouched.
   */
  async disconnect(name?: string): Promise<void> {
    const connectionName = name || this.getDefaultConnection();
    const connection = this.resolved.get(connectionName);

    if (connection) {
      await connection.disconnect();
      this.resolved.delete(connectionName);
    }
  }

  /**
   * Close every resolved connection.
   */
  async disconnectAll(): Promise<void> {
    const names = Array.from(this.resolved.keys());

    await Promise.all(names.map((name) => this.disconnect(name)));
  }

  /**
   * The dispatcher receiving CommandExecuted events from every connection.
   */
  setEventDispatcher(events: RedisEventDispatcher | null): this {
    this.events = events;
    this.eventsEnabled = events !== null;

    for (const connection of this.resolved.values()) {
      connection.setEventDispatcher(events);
    }

    return this;
  }

  getEventDispatcher(): RedisEventDispatcher | null {
    return this.events;
  }

  /**
   * Resume (or start) dispatching command events.
   * Laravel: RedisManager::enableEvents()
   */
  enableEvents(): this {
    this.eventsEnabled = true;

    for (const connection of this.resolved.values()) {
      connection.enableEvents();
    }

    return this;
  }

  /**
   * Stop dispatching command events without detaching the dispatcher.
   * Laravel: RedisManager::disableEvents()
   */
  disableEvents(): this {
    this.eventsEnabled = false;

    for (const connection of this.resolved.values()) {
      connection.disableEvents();
    }

    return this;
  }

  getDefaultConnection(): string {
    return typeof this.config.default === 'string' && this.config.default !== '' ? this.config.default : 'default';
  }

  setDefaultConnection(name: string): this {
    this.config.default = name;

    return this;
  }

  /**
   * The client driver used for connections without their own `client`
   * setting. Laravel: RedisManager::setDriver()
   */
  getDriver(): string {
    return this.driver;
  }

  setDriver(driver: string): this {
    this.driver = driver;

    return this;
  }

  getConfig(): RedisConfig {
    return this.config;
  }

  /**
   * The effective configuration for one connection name, merged under the
   * global options block. Null when the name is not configured.
   */
  connectionConfig(name: string): RedisConnectionConfig | null {
    const section = (this.config.connections ?? {})[name] ?? this.rootConfig(name);

    if (section) {
      return this.mergeOptions(section, name);
    }

    const cluster = (this.config.clusters ?? {})[name];

    if (cluster) {
      const base = Array.isArray(cluster) ? { nodes: cluster } : { ...cluster };

      return this.mergeOptions({ cluster: true, ...base }, name);
    }

    return null;
  }

  /**
   * Run a command against the default connection (Laravel's
   * RedisManager::__call forwarding).
   */
  async call<T = any>(command: string, ...parameters: any[]): Promise<T> {
    return await (this.connection().command(command, ...parameters) as Promise<T>);
  }

  /**
   * Stamp the name and the manager's event configuration onto a freshly
   * resolved connection. Laravel: RedisManager::configure()
   */
  protected configure(connection: RedisConnection, name: string): RedisConnection {
    if (typeof connection.setName === 'function') {
      connection.setName(name);
    }

    if (this.events) {
      connection.setEventDispatcher(this.events);

      if (!this.eventsEnabled) {
        connection.disableEvents();
      }
    }

    return connection;
  }

  /**
   * A Laravel-style top-level connection block (`database.redis.cache`),
   * accepted alongside the repository-shaped `connections` map.
   */
  protected rootConfig(name: string): RedisConnectionConfig | null {
    if (RESERVED_KEYS.has(name) && name !== 'default') {
      return null;
    }

    const value = this.config[name];

    if (name === 'default' && typeof value === 'string') {
      return null;
    }

    return value && typeof value === 'object' && !Array.isArray(value) ? (value as RedisConnectionConfig) : null;
  }

  /**
   * Merge the global `options` block under a connection: prefix applies
   * unless the connection sets its own, and `parameters` may be keyed per
   * connection name with a whole-map fallback
   * (Laravel: Arr::get($options, 'parameters.'.$name, Arr::get($options, 'parameters'))).
   */
  protected mergeOptions(config: RedisConnectionConfig, name: string): RedisConnectionConfig {
    const global = this.config.options ?? {};
    const globalParameters = global.parameters ?? {};
    const named = (globalParameters as Record<string, any>)[name];
    const fromOptions =
      named && typeof named === 'object' && !Array.isArray(named) ? named : (globalParameters as Record<string, any>);
    const parameters = { ...fromOptions, ...(config.parameters ?? {}) };

    return {
      prefix: global.prefix,
      ...config,
      ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
    };
  }

  protected resolveDriver(config: RedisConnectionConfig): string {
    if (typeof config.client === 'string') {
      return config.client;
    }

    // Cache/queue store configs carry driver: 'redis'; that names the
    // store driver, not a Redis client library, so it does not override.
    if (typeof config.driver === 'string' && config.driver !== 'redis') {
      return config.driver;
    }

    return this.driver;
  }

  protected isClusterConfig(config: RedisConnectionConfig): boolean {
    return (
      config.cluster === true ||
      Boolean(config.nodes && Array.isArray(config.nodes)) ||
      Boolean(config.servers && Array.isArray(config.servers))
    );
  }
}
