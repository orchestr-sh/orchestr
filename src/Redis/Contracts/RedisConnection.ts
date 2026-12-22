/**
 * Redis Connection Contract
 *
 * The shared surface every Redis connection wrapper exposes: the normal
 * Redis commands (forwarded to the underlying client by the connection
 * proxy), plus pipelines, transactions, Lua evaluation, and pub/sub with
 * its subscriber lifecycle.
 *
 * Mirrors Illuminate\Redis\Connections\Connection (whose PHP __call
 * forwarding becomes a JavaScript Proxy here) and the
 * Illuminate\Contracts\Redis\Factory the cache/queue drivers receive.
 */

/**
 * Structural subset of an ioredis-compatible client. Declared locally so
 * `ioredis` remains a true optional dependency (never statically imported
 * or type-checked) and any test double can stand in.
 */
export interface RedisCommandClient {
  [command: string]: any;
  quit?(): Promise<unknown>;
  disconnect?(): void;
  duplicate?(): RedisCommandClient;
}

/**
 * A node in a Redis cluster: `host:port` or an explicit pair.
 */
export type RedisClusterNode = string | { host: string; port: number; [option: string]: any };

/**
 * One named Redis connection, shaped after Laravel's `database.redis.*`
 * entries. ioredis-native names (`port`, `db`, `keyPrefix`, ...) are
 * accepted alongside Laravel's (`database`, `prefix`, `read_timeout`);
 * `parameters` and `options` pass straight through to the client library.
 */
export interface RedisConnectionConfig {
  /** Which client driver resolves this connection; defaults to the manager driver */
  client?: string;
  /** Alias of `client` accepted for cache/queue store-config symmetry */
  driver?: string;
  /** redis:// or rediss:// URL */
  url?: string;
  host?: string;
  port?: number | string;
  username?: string;
  password?: string;
  /** Selected database (Laravel spelling) */
  database?: number | string;
  /** Selected database (ioredis spelling) */
  db?: number | string;
  /** Key prefix applied by the client to every key command */
  prefix?: string;
  /** Connect timeout in seconds (Laravel spelling) */
  timeout?: number;
  /** Read/command timeout in seconds (Laravel spelling) */
  read_timeout?: number;
  /** Seconds between reconnection attempts (Laravel spelling) */
  retry_interval?: number | string;
  /** Run commands over TLS (also implied by a rediss:// url) */
  tls?: boolean;
  /** Treat this connection as a cluster */
  cluster?: boolean;
  /** Cluster seed nodes (`cluster: true`) */
  nodes?: RedisClusterNode[];
  /** Alias of `nodes` (Laravel's cluster server list) */
  servers?: RedisClusterNode[];
  /** Extra client options (Laravel's url-query parameters) */
  parameters?: Record<string, any>;
  /** Verbatim client-library options, merged last (ioredis spelling) */
  options?: Record<string, any>;
  /** Pre-built client; the connection never opens its own */
  client_instance?: RedisCommandClient;
  /** Lost-connection retries beyond the guaranteed idempotent retry */
  command_retries?: number;
  [setting: string]: any;
}

/**
 * Callback invoked for messages on subscribed channels.
 */
export type RedisMessageListener = (channel: string, message: string) => void;

/**
 * Callback invoked for messages on pattern-subscribed channels.
 */
export type RedisPatternListener = (pattern: string, channel: string, message: string) => void;

/**
 * A resolved Redis connection. Redis commands (`get`, `set`, `hget`, ...)
 * are not declared individually: the connection proxy forwards any unknown
 * method to the underlying client and dispatches CommandExecuted around
 * it, mirroring Laravel's __call behaviour.
 */
export interface RedisConnection {
  /** Connection name this handle was resolved under */
  getName(): string;
  /** Rename the handle (used by the manager while configuring it) */
  setName(name: string): this;
  /** The raw underlying client, created on demand */
  client(): Promise<RedisCommandClient>;
  /** True for cluster connections */
  isCluster(): boolean;
  /** Run one Redis command through the event-dispatching proxy */
  command<T = any>(method: string, ...parameters: any[]): Promise<T>;
  /** The raw command arguments prepared for CommandExecuted (secrets/payloads masked) */
  parseParametersForEvent?(command: string, parameters: any[]): any[];
  /** Queue commands in a pipeline; the callback form runs and execs */
  pipeline(callback?: (pipeline: any) => any): Promise<any>;
  /** Alias of pipeline (Laravel: PhpRedisConnection::multi is the raw client) */
  multi(callback?: (pipeline: any) => any): Promise<any>;
  /** Queue commands in a MULTI/EXEC transaction; the callback form runs and execs */
  transaction(callback?: (pipeline: any) => any): Promise<any>;
  /** Evaluate server-side Lua */
  eval(script: string, numberOfKeys: number, ...args: any[]): Promise<any>;
  /** Evaluate server-side Lua by script SHA */
  evalsha(sha: string, numberOfKeys: number, ...args: any[]): Promise<any>;
  /** SCRIPT subcommands (e.g. script('load', source)) */
  script(...args: any[]): Promise<any>;
  /** Send an arbitrary command array to the server */
  executeRaw(...parameters: any[]): Promise<any>;
  /** Publish a message on a channel */
  publish(channel: string, message: string): Promise<any>;
  /** Dedicated subscriber client (created on demand, closed by closeSubscribers) */
  subscriber(): Promise<RedisCommandClient>;
  /** Listen for messages on exact channels */
  subscribe(channels: string | string[], listener: RedisMessageListener): Promise<void>;
  /** Listen for messages on pattern-matched channels */
  psubscribe(patterns: string | string[], listener: RedisPatternListener): Promise<void>;
  /** Stop listening on exact channels (all when omitted) */
  unsubscribe(...channels: string[]): Promise<void>;
  /** Stop listening on patterns (all when omitted) */
  punsubscribe(...patterns: string[]): Promise<void>;
  /** Disconnect every subscriber client created through this connection */
  closeSubscribers(): Promise<void>;
  /** Close the underlying client; commands issued afterwards reconnect */
  disconnect(): Promise<void>;
  [command: string]: any;
}

/**
 * Anything that hands out named Redis connections - the shared
 * RedisManager, or an application-built substitute. The cache and queue
 * drivers depend on this shape rather than on the manager class.
 *
 * Mirrors Illuminate\Contracts\Redis\Factory.
 */
export interface RedisConnectionResolver {
  connection(name?: string): RedisConnection;
}

/**
 * Whether a value is a resolved Redis connection (rather than a manager or
 * a bare client).
 */
export function isRedisConnection(value: unknown): value is RedisConnection {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  return typeof (value as any).getName === 'function' && typeof (value as any).command === 'function';
}

/**
 * Whether a value hands out connections by name (a RedisManager-like
 * factory). Connections are excluded explicitly: their command proxy
 * answers any property lookup with a function, so a bare `connection`
 * check alone would also match resolved connections.
 */
export function isRedisConnectionResolver(value: unknown): value is RedisConnectionResolver {
  if (typeof value !== 'object' || value === null || isRedisConnection(value)) {
    return false;
  }

  return typeof (value as any).connection === 'function';
}
