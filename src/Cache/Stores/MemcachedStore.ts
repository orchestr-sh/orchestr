/**
 * MemcachedStore
 *
 * Memcached-backed cache store. Values are JSON-serialized under the store
 * key prefix, TTLs are normalized through the memcached expiration protocol
 * (0 = never expire, anything above 30 days must travel as an absolute UNIX
 * timestamp - Laravel's MemcachedStore converts every positive TTL the same
 * way), and counters ride the server's native INCR/DECR.
 *
 * Locks are atomic where the client exposes add/get/del semantics: `add`
 * only stores when the key is absent, so acquisition is a single command,
 * and release re-reads the owner before deleting (mirroring Laravel's
 * Illuminate\Cache\MemcachedLock, which documents the same owner-checked
 * release). Re-acquisition by the current owner succeeds so a crashed-and-
 * restarted holder never deadlocks on its own stale claim.
 *
 * The `memjs` package is an optional peer dependency: it is only imported
 * when a configuration actually needs a live client, and a missing install
 * produces a single actionable MissingMemcachedDependencyException. Clients
 * stay injectable (`client` / `clientFactory`) for tests and alternative
 * libraries, and `persistentId` pools one shared client per id across
 * stores, mirroring PECL's persistent connection key.
 *
 * Keys that memcached cannot store verbatim (whitespace/control characters,
 * or more than 250 bytes) are replaced by a deterministic SHA-256 digest,
 * keeping every engine limit a cache miss rather than an exception while
 * leaving Laravel-compatible key names untouched.
 *
 * Mirrors Laravel's Illuminate\Cache\MemcachedStore.
 *
 * @example
 * ```typescript
 * // Injected client (tests / custom libraries)
 * const store = new MemcachedStore({ client: myClient }, 'app_');
 *
 * // Live servers through the optional memjs package
 * const store = new MemcachedStore(
 *   {
 *     servers: ['127.0.0.1:11211', '127.0.0.1:11212'],
 *     persistentId: 'cache',
 *     sasl: { username: 'user', password: 'secret' },
 *   },
 *   'app_'
 * );
 *
 * await store.put('key', 'value', 3600);
 * ```
 */

import { createHash } from 'crypto';
import type { LockContract } from '@/Cache/Contracts/Lock';
import type { AtomicLockStore, LockProvider } from '@/Cache/Contracts/LockProvider';
import type { Store } from '@/Cache/Contracts/Store';
import { CacheConnectionException } from '@/Cache/CacheConnectionException';
import { MemcachedLock } from '@/Cache/Locks/MemcachedLock';
import { MissingMemcachedDependencyException } from '@/Cache/MissingMemcachedDependencyException';

/**
 * libmemcached-style result codes the client reports for each command
 * (Memcached::RES_* in PECL). Clients return the outcome of the individual
 * call instead of a shared "last result" so concurrent commands on one
 * client never race each other's status.
 */
export const MEMCACHED_RES_SUCCESS = 0;
export const MEMCACHED_RES_FAILURE = 1;
export const MEMCACHED_RES_NOTSTORED = 14;
export const MEMCACHED_RES_NOTFOUND = 16;

/** libmemcached-style result names paired with the codes above */
export const MEMCACHED_MESSAGES = {
  SUCCESS: 'SUCCESS',
  STORED: 'STORED',
  DELETED: 'DELETED',
  NOT_STORED: 'NOT_STORED',
  NOT_FOUND: 'NOT_FOUND',
  NOT_NUMERIC: 'NOT_NUMERIC',
  FAILURE: 'FAILURE',
} as const;

/** Maximum key length memcached accepts (whitespace and control bytes are also illegal) */
export const MEMCACHED_MAX_KEY_BYTES = 250;

/** Expirations above this many seconds must travel as absolute UNIX timestamps */
export const MEMCACHED_ABSOLUTE_EXPIRATION_THRESHOLD = 2592000;

/** Result of a single client command: payload plus the server's verdict */
export interface MemcachedResult<T = any> {
  /** Command payload: the stored value, the counter after arithmetic, ... */
  value: T | null;
  /** MEMCACHED_RES_* code of the outcome */
  code: number;
  /** MEMCACHED_MESSAGES_* name of the outcome */
  message: string;
}

/**
 * Structural subset of an async memcached client used by this store.
 * Declaring it locally keeps `memjs` a true optional dependency (no static
 * import, no compile-time type requirement) and allows injecting test
 * doubles or bindings for other libraries. Values reach the client already
 * serialized to strings; lock owners are raw strings.
 */
export interface MemcachedClient {
  get(key: string): Promise<MemcachedResult>;
  getMulti(keys: string[]): Promise<MemcachedResult<Record<string, unknown>>>;
  set(key: string, value: string, expiration: number): Promise<MemcachedResult<boolean>>;
  add(key: string, value: string, expiration: number): Promise<MemcachedResult<boolean>>;
  del(key: string): Promise<MemcachedResult<boolean>>;
  increment(key: string, offset: number): Promise<MemcachedResult<number>>;
  decrement(key: string, offset: number): Promise<MemcachedResult<number>>;
  flush(): Promise<MemcachedResult<boolean>>;
  /** Native TOUCH where the client provides it; the store emulates touch without one */
  touch?(key: string, expiration: number): Promise<MemcachedResult<boolean>>;
  disconnect?(): void | Promise<void>;
}

/**
 * Store configuration. Besides the live connection details it doubles as
 * the test seam: `client` injects a ready client and `clientFactory`
 * replaces the lazy memjs connector entirely.
 */
export interface MemcachedStoreConfig {
  /** One or many servers: 'host:port', an array, or a { 'host:port': weight } map */
  servers?: string | string[] | Record<string, number>;
  /** Single-server shorthand */
  host?: string;
  /** Single-server shorthand */
  port?: number;
  /** Share one client across stores with the same id (PECL persistent connections) */
  persistentId?: string;
  /** SASL credentials (memjs sends them when the server requires auth) */
  username?: string;
  /** SASL password */
  password?: string;
  /** SASL credentials grouped Laravel-style */
  sasl?: { username: string; password: string };
  /** Extra options forwarded to the underlying client (timeout, retries, ...) */
  options?: Record<string, any>;
  /** Injected client - wins over everything else */
  client?: MemcachedClient;
  /** Factory replacing the built-in memjs connector (alternative libraries, tests) */
  clientFactory?: (config: MemcachedStoreConfig) => MemcachedClient | Promise<MemcachedClient>;
}

/** Anything the constructor accepts: a live client or a configuration record */
export type MemcachedStoreSource = MemcachedClient | MemcachedStoreConfig | Record<string, any>;

/** Module name lives in a variable so bundlers keep memjs optional */
const MEMJS_MODULE = 'memjs';

/**
 * Clients pooled by persistentId, mirroring PECL's global persistent
 * connection registry: two stores configured with the same id share one
 * socket pool instead of one per store.
 */
const persistentClients: Map<string, Promise<MemcachedClient>> = new Map();

export class MemcachedStore implements Store, LockProvider, AtomicLockStore {
  /** Store key prefix applied to every key */
  protected prefix: string;
  /** Live-connection configuration (empty when a client was injected) */
  protected config: MemcachedStoreConfig;
  /** Resolved client, or the promise building it (so concurrent calls share one connection) */
  protected client: MemcachedClient | null = null;
  protected clientPromise: Promise<MemcachedClient> | null = null;
  /** Whether this store built (and therefore may close) the client */
  protected ownsClient: boolean = false;

  constructor(source: MemcachedStoreSource = {}, prefix?: string) {
    if (isMemcachedClient(source)) {
      this.config = {};
      this.prefix = prefix ?? '';
      this.client = source;

      return;
    }

    this.config = source ?? {};
    this.prefix = prefix ?? '';

    if (this.config.client) {
      this.client = this.config.client;
    }
  }

  // --- Store contract ---

  async get<T = any>(key: string): Promise<T | null> {
    const client = await this.getClient();
    const reply = await this.attempt('get', () => client.get(this.prefixedKey(key)));

    if (reply.code === MEMCACHED_RES_SUCCESS) {
      return this.unserialize<T>(reply.value);
    }

    if (reply.code === MEMCACHED_RES_NOTFOUND) {
      return null;
    }

    throw this.failed('get', reply);
  }

  async many<T = any>(keys: string[]): Promise<Record<string, T | null>> {
    const result: Record<string, T | null> = {};

    if (keys.length === 0) {
      return result;
    }

    const client = await this.getClient();
    const prefixed = keys.map((key) => this.prefixedKey(key));
    const reply = await this.attempt('getMulti', () => client.getMulti(prefixed));

    if (reply.code !== MEMCACHED_RES_SUCCESS && reply.code !== MEMCACHED_RES_NOTFOUND) {
      throw this.failed('getMulti', reply);
    }

    const values = reply.value ?? {};

    keys.forEach((key, index) => {
      const raw = values[prefixed[index]];
      result[key] = raw === undefined || raw === null ? null : this.unserialize<T>(raw);
    });

    return result;
  }

  async put<T = any>(key: string, value: T, seconds: number): Promise<boolean> {
    const client = await this.getClient();
    const reply = await this.attempt('set', () =>
      client.set(this.prefixedKey(key), this.serialize(value), this.calculateExpiration(seconds))
    );

    if (reply.code === MEMCACHED_RES_SUCCESS) {
      return true;
    }

    // A rejected store condition is a plain miss, not a broken connection;
    // anything else means the server did not take the write.
    if (reply.code === MEMCACHED_RES_NOTSTORED || reply.code === MEMCACHED_RES_NOTFOUND) {
      return false;
    }

    throw this.failed('set', reply);
  }

  async putMany<T = any>(values: Record<string, T>, seconds: number): Promise<boolean> {
    const entries = Object.entries(values);

    if (entries.length === 0) {
      return true;
    }

    const expiration = this.calculateExpiration(seconds);
    const client = await this.getClient();
    let stored = true;

    for (const [key, value] of entries) {
      const reply = await this.attempt('set', () =>
        client.set(this.prefixedKey(key), this.serialize(value), expiration)
      );

      if (reply.code !== MEMCACHED_RES_SUCCESS) {
        if (reply.code !== MEMCACHED_RES_NOTSTORED && reply.code !== MEMCACHED_RES_NOTFOUND) {
          throw this.failed('set', reply);
        }

        stored = false;
      }
    }

    return stored;
  }

  async increment(key: string, value: number = 1): Promise<number | boolean> {
    return this.adjust(key, value);
  }

  async decrement(key: string, value: number = 1): Promise<number | boolean> {
    // memcached counters are unsigned: a missing counter lands on 0, the
    // same way Laravel's decrement seeds one.
    return this.adjust(key, -value, 0);
  }

  async add<T = any>(key: string, value: T, seconds: number): Promise<boolean> {
    const client = await this.getClient();
    const reply = await this.attempt('add', () =>
      client.add(this.prefixedKey(key), this.serialize(value), this.calculateExpiration(seconds))
    );

    if (reply.code === MEMCACHED_RES_SUCCESS) {
      return true;
    }

    if (reply.code === MEMCACHED_RES_NOTSTORED || reply.code === MEMCACHED_RES_NOTFOUND) {
      return false;
    }

    throw this.failed('add', reply);
  }

  async forever<T = any>(key: string, value: T): Promise<boolean> {
    return this.put(key, value, 0);
  }

  async forget(key: string): Promise<boolean> {
    const client = await this.getClient();
    const reply = await this.attempt('delete', () => client.del(this.prefixedKey(key)));

    if (reply.code === MEMCACHED_RES_SUCCESS) {
      return true;
    }

    if (reply.code === MEMCACHED_RES_NOTFOUND || reply.code === MEMCACHED_RES_NOTSTORED) {
      return false;
    }

    throw this.failed('delete', reply);
  }

  /**
   * Flush the whole memcached instance. memcached has no prefixed flush -
   * Laravel's MemcachedStore::flush is the same flush_all, so a store
   * sharing a server with other applications wipes their entries too.
   */
  async flush(): Promise<boolean> {
    const client = await this.getClient();
    const reply = await this.attempt('flush', () => client.flush());

    if (reply.code === MEMCACHED_RES_SUCCESS) {
      return true;
    }

    throw this.failed('flush', reply);
  }

  /**
   * Extend the lifetime of a key without touching its value. Uses the
   * client's native TOUCH when it has one and otherwise rewrites the raw
   * stored payload. A null `expiration` (or a non-positive TTL) stores the
   * key forever.
   */
  async touch(key: string, seconds: number | null): Promise<boolean> {
    const client = await this.getClient();
    const prefixed = this.prefixedKey(key);
    const expiration = seconds === null ? 0 : this.calculateExpiration(seconds);

    const touch = typeof client.touch === 'function' ? client.touch.bind(client) : null;

    if (touch) {
      const reply = await this.attempt('touch', () => touch(prefixed, expiration));

      if (reply.code === MEMCACHED_RES_SUCCESS) {
        return true;
      }

      if (reply.code === MEMCACHED_RES_NOTFOUND) {
        return false;
      }

      throw this.failed('touch', reply);
    }

    const current = await this.attempt('get', () => client.get(prefixed));

    if (current.code !== MEMCACHED_RES_SUCCESS || current.value === null) {
      return false;
    }

    const raw = typeof current.value === 'string' ? current.value : this.serialize(current.value);
    const reply = await this.attempt('set', () => client.set(prefixed, raw, expiration));

    if (reply.code === MEMCACHED_RES_SUCCESS) {
      return true;
    }

    if (reply.code === MEMCACHED_RES_NOTSTORED || reply.code === MEMCACHED_RES_NOTFOUND) {
      return false;
    }

    throw this.failed('set', reply);
  }

  getPrefix(): string {
    return this.prefix;
  }

  setPrefix(prefix: string): void {
    this.prefix = prefix;
  }

  // --- LockProvider / AtomicLockStore ---

  /**
   * Get an atomic lock for the given name
   */
  lock(name: string, seconds: number = 0, owner?: string): LockContract {
    return new MemcachedLock(this, name, seconds, owner);
  }

  /**
   * Restore a lock instance using the original owner identifier
   */
  restoreLock(name: string, owner: string): LockContract {
    return new MemcachedLock(this, name, 0, owner);
  }

  /**
   * Atomic acquisition: ADD only stores when the key is absent. A NOT_STORED
   * answer keeps the lock held, so it is ours only when the stored owner
   * matches (the same owner-checked claim Laravel's MemcachedLock documents).
   */
  async acquireLock(name: string, seconds: number, owner: string): Promise<boolean> {
    const client = await this.getClient();
    const prefixed = this.prefixedKey(name);
    const reply = await this.attempt('add', () => client.add(prefixed, owner, this.calculateExpiration(seconds)));

    if (reply.code === MEMCACHED_RES_SUCCESS) {
      return true;
    }

    if (reply.code === MEMCACHED_RES_NOTSTORED || reply.code === MEMCACHED_RES_NOTFOUND) {
      return (await this.getLockOwner(name)) === owner;
    }

    throw this.failed('add', reply);
  }

  /**
   * Release the lock only while the stored owner still matches
   */
  async releaseLock(name: string, owner: string): Promise<boolean> {
    if ((await this.getLockOwner(name)) !== owner) {
      return false;
    }

    return this.forget(name);
  }

  /**
   * Release the lock regardless of ownership
   */
  async forceReleaseLock(name: string): Promise<boolean> {
    return this.forget(name);
  }

  /**
   * Read the raw owner value of the lock (no deserialization)
   */
  async getLockOwner(name: string): Promise<string | null> {
    const client = await this.getClient();
    const reply = await this.attempt('get', () => client.get(this.prefixedKey(name)));

    if (reply.code === MEMCACHED_RES_NOTFOUND || reply.value === null) {
      return null;
    }

    if (reply.code !== MEMCACHED_RES_SUCCESS) {
      throw this.failed('get', reply);
    }

    return typeof reply.value === 'string' ? reply.value : String(reply.value);
  }

  // --- Client access ---

  /**
   * The resolved client, connecting lazily (once) through the configured
   * factory. ioredis-style: memjs is only imported when this actually runs.
   */
  async getClient(): Promise<MemcachedClient> {
    if (this.client) {
      return this.client;
    }

    if (!this.clientPromise) {
      this.clientPromise = createMemcachedClient(this.config).then(
        (client) => {
          this.client = client;
          // Pooled (persistent) clients outlive the store, exactly like
          // PECL persistent connections; only store-built clients are ours.
          this.ownsClient = client !== this.config.client && !this.config.persistentId;

          return client;
        },
        (error) => {
          // A failed connect is retryable: drop the memo so the next call
          // (or a fixed-up configuration) can try again.
          this.clientPromise = null;

          throw error;
        }
      );
    }

    return this.clientPromise;
  }

  /**
   * Alias of getClient() kept for Laravel parity (getMemcached()).
   */
  async getMemcached(): Promise<MemcachedClient> {
    return this.getClient();
  }

  /**
   * Close the underlying connection (no-op when never connected). Clients
   * the store was constructed with stay open - the store does not own them;
   * persistent-pool clients are evicted from the pool.
   */
  async disconnect(): Promise<void> {
    const client = await this.settledClient();

    if (!client || !this.ownsClient) {
      return;
    }

    this.client = null;
    this.clientPromise = null;
    this.ownsClient = false;

    if (this.config.persistentId) {
      persistentClients.delete(this.config.persistentId);
    }

    if (typeof client.disconnect === 'function') {
      await client.disconnect();
    }
  }

  /** The client once it exists, without triggering a new connection */
  protected async settledClient(): Promise<MemcachedClient | null> {
    if (this.client) {
      return this.client;
    }

    if (!this.clientPromise) {
      return null;
    }

    try {
      return await this.clientPromise;
    } catch {
      return null;
    }
  }

  // --- Internals ---

  /**
   * memcached TTL protocol: 0 never expires, positive values travel as
   * absolute UNIX timestamps (Laravel's calculateExpiration does the same),
   * which sidesteps the 30-day relative/absolute ambiguity entirely.
   */
  protected calculateExpiration(seconds: number): number {
    if (seconds <= 0) {
      return 0;
    }

    return Math.floor(Date.now() / 1000) + Math.ceil(seconds);
  }

  /**
   * Prefixed key, digesting names memcached would reject outright
   */
  protected prefixedKey(key: string): string {
    const prefixed = `${this.prefix}${key}`;

    if (isValidMemcachedKey(prefixed)) {
      return prefixed;
    }

    return `${this.prefix}${createHash('sha256').update(prefixed).digest('hex')}`;
  }

  protected serialize(value: any): string {
    return JSON.stringify(value);
  }

  protected unserialize<T = any>(raw: unknown): T {
    if (typeof raw !== 'string') {
      return raw as T;
    }

    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  }

  /**
   * Shared increment/decrement: try the server-side counter, seed it when
   * the key is missing, and drop non-numeric payloads like RedisStore does.
   */
  protected async adjust(key: string, offset: number, seed: number = offset): Promise<number | boolean> {
    const client = await this.getClient();
    const prefixed = this.prefixedKey(key);
    const command = offset >= 0 ? 'increment' : 'decrement';
    const reply = await this.attempt(command, () =>
      offset >= 0 ? client.increment(prefixed, offset) : client.decrement(prefixed, -offset)
    );

    if (reply.code === MEMCACHED_RES_SUCCESS && reply.value !== null) {
      return reply.value;
    }

    if (reply.code === MEMCACHED_RES_NOTFOUND) {
      const seeded = await this.attempt('set', () => client.set(prefixed, String(seed), 0));

      if (seeded.code !== MEMCACHED_RES_SUCCESS) {
        if (seeded.code !== MEMCACHED_RES_NOTSTORED && seeded.code !== MEMCACHED_RES_NOTFOUND) {
          throw this.failed('set', seeded);
        }

        // Lost the seed race to another writer - treat it like the counter
        // already existing without numeric payload.
        return false;
      }

      return seed;
    }

    if (reply.code === MEMCACHED_RES_FAILURE) {
      // A non-numeric payload cannot be counted; drop the key so the next
      // attempt starts fresh (mirrors Laravel's RedisStore behaviour).
      await this.forget(key);
      return false;
    }

    throw this.failed(command, reply);
  }

  /**
   * A transport failure never masquerades as a cache miss: rejections from
   * the client surface as framework cache exceptions with the original
   * error on `cause`.
   */
  protected async attempt<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof CacheConnectionException || error instanceof MissingMemcachedDependencyException) {
        throw error;
      }

      throw new CacheConnectionException('memcached', operation, error);
    }
  }

  /**
   * An unexpected result code from a healthy connection still means the
   * server refused the operation.
   */
  protected failed(operation: string, reply: MemcachedResult): CacheConnectionException {
    return new CacheConnectionException(
      'memcached',
      operation,
      new Error(`unexpected server result [${reply.message}] (code ${reply.code})`)
    );
  }
}

/**
 * Whether the value looks like an injectable client rather than a config record
 */
function isMemcachedClient(source: MemcachedStoreSource | undefined | null): source is MemcachedClient {
  const candidate = source as Partial<MemcachedClient> | undefined;

  return (
    typeof candidate?.get === 'function' &&
    typeof candidate?.set === 'function' &&
    typeof candidate?.getMulti === 'function'
  );
}

/**
 * Keys memcached accepts verbatim: printable, no whitespace or control
 * bytes, at most 250 bytes long.
 */
export function isValidMemcachedKey(key: string): boolean {
  if (Buffer.byteLength(key) > MEMCACHED_MAX_KEY_BYTES) {
    return false;
  }

  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index);

    // Space (0x20), every control byte below it, and DEL are all illegal.
    if (code < 0x21 || code === 0x7f) {
      return false;
    }
  }

  return true;
}

/**
 * Minimal structural view of a memjs client (promise mode). Module-local so
 * `memjs` never becomes a compile-time requirement.
 */
interface MemjsClientLike {
  get(key: string): Promise<{ value?: Buffer | string | null } | null>;
  set(key: string, value: string, options: { expires: number }): Promise<unknown>;
  add(key: string, value: string, options: { expires: number }): Promise<unknown>;
  delete(key: string): Promise<unknown>;
  increment(key: string, amount: number, options?: Record<string, any>): Promise<any>;
  decrement(key: string, amount: number, options?: Record<string, any>): Promise<any>;
  touch?(key: string, expiration: number): Promise<unknown>;
  flush(): Promise<unknown>;
  end?(): void;
  close?(): void;
}

/**
 * Build a client for the given configuration: the injected factory first,
 * the persistent pool second, and a lazily imported memjs client last.
 */
export async function createMemcachedClient(config: MemcachedStoreConfig = {}): Promise<MemcachedClient> {
  const persistentId = config.persistentId ?? '';

  if (persistentId !== '') {
    const pooled = persistentClients.get(persistentId);

    if (pooled) {
      return pooled;
    }

    const created = connectMemcached(config);

    persistentClients.set(persistentId, created);

    created.catch(() => {
      persistentClients.delete(persistentId);
    });

    return created;
  }

  return await connectMemcached(config);
}

/**
 * Build one client: the injected factory first (alternative libraries,
 * tests), a lazily imported memjs connection last.
 */
async function connectMemcached(config: MemcachedStoreConfig): Promise<MemcachedClient> {
  if (config.clientFactory) {
    return await config.clientFactory(config);
  }

  return await connectMemjs(config);
}

/**
 * Lazy-import memjs and connect it to the configured servers. A missing
 * install produces one actionable MissingMemcachedDependencyException.
 */
async function connectMemjs(config: MemcachedStoreConfig): Promise<MemcachedClient> {
  let module: any;

  try {
    module = await import(MEMJS_MODULE);
  } catch (error) {
    throw new MissingMemcachedDependencyException(undefined, { cause: error });
  }

  const Client = module?.Client ?? module?.default?.Client;

  if (typeof Client?.create !== 'function') {
    throw new MissingMemcachedDependencyException(
      `The installed '${MEMJS_MODULE}' package does not export a usable Client.`
    );
  }

  const sasl = config.sasl ?? { username: config.username, password: config.password };
  const options: Record<string, any> = {
    ...(sasl?.username ? { username: sasl.username, password: sasl.password } : {}),
    ...config.options,
  };

  return wrapMemjsClient(Client.create(memjsServersString(config), options));
}

/**
 * Normalise the server configuration into memjs's comma-separated
 * 'host:port,...' form. Weight objects keep their locations (memjs has no
 * weights; the consistent hash ring is uniform).
 */
function memjsServersString(config: MemcachedStoreConfig): string {
  const servers = config.servers ?? (config.host ? [`${config.host}:${config.port ?? 11211}`] : ['127.0.0.1:11211']);

  const locations = Array.isArray(servers) ? servers : typeof servers === 'string' ? [servers] : Object.keys(servers);

  return locations.map((location) => String(location).trim()).join(',');
}

/**
 * Adapt a memjs client into the store's MemcachedClient contract: memjs
 * resolves booleans/values and rejects with prefixed protocol errors, so
 * the wrapper maps both onto result codes the store understands. Genuine
 * transport rejections propagate untouched for attempt() to wrap.
 */
export function wrapMemjsClient(memjs: MemjsClientLike): MemcachedClient {
  const classify = (error: unknown): MemcachedResult | null => {
    const message = error instanceof Error ? error.message : String(error);

    if (/key not found|item not found/i.test(message)) {
      return { value: null, code: MEMCACHED_RES_NOTFOUND, message: MEMCACHED_MESSAGES.NOT_FOUND };
    }

    if (/item is not stored|item not stored|key exists/i.test(message)) {
      return { value: null, code: MEMCACHED_RES_NOTSTORED, message: MEMCACHED_MESSAGES.NOT_STORED };
    }

    if (/non-numeric|not numeric/i.test(message)) {
      return { value: null, code: MEMCACHED_RES_FAILURE, message: MEMCACHED_MESSAGES.NOT_NUMERIC };
    }

    return null;
  };

  const status = (ok: unknown, okMessage: string, refusedMessage: string): MemcachedResult<boolean> =>
    ok
      ? { value: true, code: MEMCACHED_RES_SUCCESS, message: okMessage }
      : { value: false, code: MEMCACHED_RES_NOTSTORED, message: refusedMessage };

  const memjsTouch = typeof memjs.touch === 'function' ? memjs.touch.bind(memjs) : null;

  return {
    async get(key) {
      const reply = await memjs.get(key);
      const value = reply?.value;

      if (value === null || value === undefined) {
        return { value: null, code: MEMCACHED_RES_NOTFOUND, message: MEMCACHED_MESSAGES.NOT_FOUND };
      }

      return {
        value: typeof value === 'string' ? value : value.toString(),
        code: MEMCACHED_RES_SUCCESS,
        message: MEMCACHED_MESSAGES.SUCCESS,
      };
    },

    async getMulti(keys) {
      const values: Record<string, unknown> = {};

      await Promise.all(
        keys.map(async (key) => {
          const reply = await memjs.get(key);
          const value = reply?.value;

          values[key] =
            value === null || value === undefined
              ? null
              : typeof value === 'string'
                ? value
                : Buffer.isBuffer(value)
                  ? value.toString()
                  : String(value);
        })
      );

      return { value: values, code: MEMCACHED_RES_SUCCESS, message: MEMCACHED_MESSAGES.SUCCESS };
    },

    async set(key, value, expiration) {
      try {
        return status(
          await memjs.set(key, value, { expires: expiration }),
          MEMCACHED_MESSAGES.STORED,
          MEMCACHED_MESSAGES.NOT_STORED
        );
      } catch (error) {
        const mapped = classify(error);

        if (mapped) {
          return { value: false, code: mapped.code, message: mapped.message };
        }

        throw error;
      }
    },

    async add(key, value, expiration) {
      try {
        return status(
          await memjs.add(key, value, { expires: expiration }),
          MEMCACHED_MESSAGES.STORED,
          MEMCACHED_MESSAGES.NOT_STORED
        );
      } catch (error) {
        const mapped = classify(error);

        if (mapped) {
          return { value: false, code: mapped.code, message: mapped.message };
        }

        throw error;
      }
    },

    async del(key) {
      try {
        const deleted = await memjs.delete(key);

        return deleted
          ? { value: true, code: MEMCACHED_RES_SUCCESS, message: MEMCACHED_MESSAGES.DELETED }
          : { value: false, code: MEMCACHED_RES_NOTFOUND, message: MEMCACHED_MESSAGES.NOT_FOUND };
      } catch (error) {
        const mapped = classify(error);

        if (mapped) {
          return { value: false, code: mapped.code, message: mapped.message };
        }

        throw error;
      }
    },

    async increment(key, offset) {
      return count(memjs, 'increment', key, offset);
    },

    async decrement(key, offset) {
      return count(memjs, 'decrement', key, offset);
    },

    async flush() {
      await memjs.flush();

      return { value: true, code: MEMCACHED_RES_SUCCESS, message: MEMCACHED_MESSAGES.SUCCESS };
    },

    ...(memjsTouch
      ? {
          async touch(key: string, expiration: number): Promise<MemcachedResult<boolean>> {
            const touched = await memjsTouch(key, expiration);

            return touched
              ? { value: true, code: MEMCACHED_RES_SUCCESS, message: MEMCACHED_MESSAGES.SUCCESS }
              : { value: false, code: MEMCACHED_RES_NOTFOUND, message: MEMCACHED_MESSAGES.NOT_FOUND };
          },
        }
      : {}),

    async disconnect() {
      if (typeof memjs.close === 'function') {
        memjs.close();
      } else if (typeof memjs.end === 'function') {
        memjs.end();
      }
    },
  };
}

/**
 * memjs counter calls resolve { success, value } and reject with protocol
 * errors the classifier maps back onto NOT_FOUND / NOT_NUMERIC.
 */
async function count(
  memjs: MemjsClientLike,
  command: 'increment' | 'decrement',
  key: string,
  offset: number
): Promise<MemcachedResult<number>> {
  try {
    const reply = await memjs[command](key, offset);
    const value = typeof reply === 'object' && reply !== null ? reply.value : reply;

    if (typeof value !== 'number') {
      return { value: null, code: MEMCACHED_RES_FAILURE, message: MEMCACHED_MESSAGES.FAILURE };
    }

    return { value, code: MEMCACHED_RES_SUCCESS, message: MEMCACHED_MESSAGES.SUCCESS };
  } catch (error) {
    const mapped = classifyCounterError(error);

    if (mapped) {
      return mapped;
    }

    throw error;
  }
}

function classifyCounterError(error: unknown): MemcachedResult<number> | null {
  const message = error instanceof Error ? error.message : String(error);

  if (/key not found|item not found/i.test(message)) {
    return { value: null, code: MEMCACHED_RES_NOTFOUND, message: MEMCACHED_MESSAGES.NOT_FOUND };
  }

  if (/non-numeric|not numeric/i.test(message)) {
    return { value: null, code: MEMCACHED_RES_FAILURE, message: MEMCACHED_MESSAGES.NOT_NUMERIC };
  }

  if (/item is not stored|item not stored/i.test(message)) {
    return { value: null, code: MEMCACHED_RES_NOTSTORED, message: MEMCACHED_MESSAGES.NOT_STORED };
  }

  return null;
}

/** Drop every pooled client - exposed for test isolation of persistent pools */
export function resetMemcachedClientPool(): void {
  persistentClients.clear();
}
