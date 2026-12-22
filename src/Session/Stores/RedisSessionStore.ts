/**
 * RedisSessionStore
 *
 * Keeps sessions in Redis through the shared connection manager, mirroring
 * Laravel's `redis` session driver: the framework-encoded payload (the seal
 * shared with the database store) lives under one key per session ID, every
 * write refreshes the key's TTL to the configured lifetime, and reads never
 * touch storage beyond a single GET - a read alone creates no key and never
 * extends one. Expiry is Redis's job, so `gc()` reports zero pruned sessions:
 * `session:garbage-collect` stays compatible, it just has nothing to do.
 *
 * Key layout: `<prefix><id>` for the payload and `<prefix>lock:<id>` for the
 * optional request lock. The prefix comes from config `prefix` and defaults to
 * `orchestr_session_`, so session keys can never collide with the cache
 * (`orchestr_cache_`) or queue (`queues:`) keyspaces.
 *
 * With config `block` on, requests that share a session ID wait behind each
 * other: the lock is claimed atomically (`SET NX EX`), retried until
 * `block_wait_seconds` elapses - after which a LockTimeoutException surfaces
 * rather than a silent race - and released through an owner-checked Lua script
 * on every success and error path, including a failed read or a failed write.
 * A release that cannot reach Redis is bounded by `block_lock_seconds`: the
 * lock expires on its own, so a crashed request never wedges the session.
 *
 * Storage is reached through a structural seam (`redis`/`client` config) and
 * lazily through the container's `redis` manager, the same way the cache and
 * queue drivers consume ticket 054's shared connections: the store resolves
 * its connection per operation, never owns or disconnects the client, and
 * `connection` picks the named block (Laravel's `session.connection`). A
 * missing Redis service fails loudly with a clear message; the cookie keeps
 * carrying the session ID either way.
 *
 * Persistence is asynchronous like the database driver: `await store.start()`
 * reads, save() queues the write, and `await store.whenSaved()` drains the
 * queue (and releases the lock). StartSession does all of that for you.
 *
 * @example
 * ```typescript
 * const store = new RedisSessionStore({
 *   driver: 'redis',
 *   connection: 'sessions',
 *   prefix: 'orchestr_session_',
 *   lifetime: 120,
 *   block: true,
 * }, id);
 *
 * await store.start();
 * store.put('greeting', 'hello');
 * store.save();
 * await store.whenSaved();
 * ```
 */

import type { RedisConnection, RedisConnectionResolver } from '@/Redis/Contracts/RedisConnection';
import { LockTimeoutException } from '@/Cache/Locks/LockTimeoutException';
import { isRedisConnectionResolver } from '@/Redis/Contracts/RedisConnection';
import { Str } from '@/Support/Str';
import type { PayloadSessionStoreConfig } from './PayloadSessionStore';
import { PayloadSessionStore } from './PayloadSessionStore';

/**
 * Structural subset of an ioredis-compatible client for the commands this
 * store issues. Declared locally so `ioredis` stays a true optional
 * dependency and any test double can stand in; a shared Redis connection
 * satisfies it through its command proxy.
 */
export interface RedisSessionClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...options: (string | number)[]): Promise<'OK' | null>;
  del(...keys: string[]): Promise<number>;
  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<any>;
  [command: string]: any;
}

/**
 * Anything the store accepts as its storage: the shared Redis manager, an
 * already-resolved connection, or a bare (test) client.
 */
export type RedisSessionSource = RedisConnectionResolver | RedisConnection | RedisSessionClient;

export interface RedisSessionStoreConfig extends PayloadSessionStoreConfig {
  /** Redis connection name; the manager's default connection when unset */
  connection?: string | null;
  /** Key prefix for payload and lock keys; `orchestr_session_` by default */
  prefix?: string;
  /** Serialize concurrent requests on the same session ID (Laravel `session.block`) */
  block?: boolean;
  /** Seconds a held lock survives without its owner (Laravel `session.block_lock_seconds`) */
  block_lock_seconds?: number;
  /** Seconds to wait for the lock before failing (Laravel `session.block_wait_seconds`) */
  block_wait_seconds?: number;
  /** Milliseconds between lock acquisition retries */
  block_retry_ms?: number;
  /** Redis source seam, consulted before the container's `redis` binding */
  redis?: () => RedisSessionSource | null;
  /** Pre-built manager/connection/client, for tests and owned connections */
  client?: RedisSessionSource;
}

/**
 * Atomic lock release: delete the session lock only when it is still owned by
 * the requesting store, so a store whose lock already expired can never delete
 * the lock a later request claimed. Mirrors the release script the cache's
 * Redis store uses.
 */
export const REDIS_SESSION_RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end

return 0
`;

/**
 * Prefix keeping session keys out of the cache (`orchestr_cache_`) and queue
 * (`queues:`) keyspaces when none is configured.
 */
const DEFAULT_PREFIX = 'orchestr_session_';

/**
 * Laravel's session blocking defaults: hold a lock at most 10s, wait at most
 * 10s for one.
 */
const DEFAULT_LOCK_SECONDS = 10;
const DEFAULT_WAIT_SECONDS = 10;
const DEFAULT_RETRY_MS = 100;

export class RedisSessionStore extends PayloadSessionStore {
  /**
   * Key prefix applied to payload and lock keys
   */
  protected readonly keyPrefix: string;

  /**
   * Identity this store claims its session lock under; release is owner-checked
   */
  protected readonly lockOwner: string = Str.random(40);

  /**
   * Whether the lock for lockedId is currently held by this store
   */
  private lockHeld = false;

  /**
   * The session ID the lock was claimed for; regeneration may move the
   * payload to a new ID while this request still owns the old lock
   */
  private lockedId: string | null = null;

  constructor(
    protected config: RedisSessionStoreConfig,
    id: string = Str.random(40)
  ) {
    super(config, id);

    this.keyPrefix = typeof config.prefix === 'string' ? config.prefix : DEFAULT_PREFIX;
  }

  /**
   * Take the request lock first when blocking is configured, then read like
   * every payload store. A read failure (or a Redis that cannot be reached at
   * all) releases the lock before the error surfaces, so one broken request
   * cannot stall the session until the lock times out.
   * Laravel: StartSession::lockIfNecessary() before Store::start()
   */
  async start(): Promise<void> {
    if (this.isStarted()) {
      return;
    }

    await this.acquireLock();

    try {
      await super.start();
    } catch (error) {
      await this.releaseLock();

      throw error;
    }
  }

  /**
   * Drain the queued writes, then release the request lock - whether or not
   * the writes landed. This is the middleware's end-of-request seam.
   */
  async whenSaved(): Promise<void> {
    try {
      await super.whenSaved();
    } finally {
      await this.releaseLock();
    }
  }

  /**
   * GET the payload key for this session's ID. A miss reads as a missing
   * session; nothing is written, so reads neither create keys nor refresh
   * their TTL.
   * Laravel: CacheBasedSessionHandler::read() on the cache redis store
   */
  protected async fetch(): Promise<Record<string, any> | null> {
    const client = await this.redis();
    const raw = await client.get(this.payloadKey(this.getId()));

    return raw === null || raw === undefined ? null : this.decode(raw);
  }

  /**
   * Queue SET of the encoded payload with the TTL refreshed to the full
   * configured lifetime - Laravel's cache `put(..., lifetime * 60)`, which is
   * what makes expiry slide forward on every write. A non-positive lifetime
   * stores without an expiry instead. Encoding runs inside the queued task so
   * a seal that cannot be applied surfaces through whenSaved() rather than
   * breaking the response, matching the database driver.
   * Laravel: CacheBasedSessionHandler::write()
   */
  protected write(attributes: Record<string, any>): void {
    const id = this.getId();
    const ttl = this.lifetimeSeconds();

    this.enqueue(async () => {
      const client = await this.redis();
      const encoded = this.encode(attributes);

      if (ttl > 0) {
        await client.set(this.payloadKey(id), encoded, 'EX', Math.ceil(ttl));
      } else {
        await client.set(this.payloadKey(id), encoded);
      }
    });
  }

  /**
   * Queue deleting the payload key stored for a session ID; regeneration and
   * invalidation take the old key with them
   * Laravel: CacheBasedSessionHandler::destroy()
   */
  protected destroy(id: string): void {
    this.enqueue(async () => {
      const client = await this.redis();

      await client.del(this.payloadKey(id));
    });
  }

  /**
   * Report no pruned sessions: Redis expires every key with its own TTL, so
   * there is no backlog to collect and no SCAN over the keyspace is needed.
   * `session:garbage-collect` runs through this method and stays compatible.
   * Laravel: CacheBasedSessionHandler::gc()
   */
  gc(_seconds?: number): number {
    return 0;
  }

  /**
   * The Redis source for one operation, resolved lazily so a manager
   * connected after this store was built is still found - and re-resolved so
   * a manager purge() takes effect. Config seams win over the container's
   * shared `redis` manager; a resolver hands out the configured connection.
   * Laravel: SessionManager::createRedisDriver()
   */
  protected async redis(): Promise<RedisSessionClient> {
    const source = this.config.client ?? this.resolveSource();

    if (!source) {
      throw new Error(
        'The [redis] session driver needs a Redis connection. Register the RedisServiceProvider ' +
          'or provide a `redis`/`client` seam in the session store config.'
      );
    }

    if (isRedisConnectionResolver(source)) {
      return source.connection(this.config.connection ?? undefined) as unknown as RedisSessionClient;
    }

    return source as RedisSessionClient;
  }

  /**
   * The configured seam or the container's shared Redis manager
   */
  protected resolveSource(): RedisSessionSource | null {
    const fromConfig = typeof this.config.redis === 'function' ? this.config.redis() : null;

    return fromConfig ?? this.bound<RedisConnectionResolver>('redis');
  }

  /**
   * Claim the session lock atomically, retrying until the bounded wait
   * expires. The lock carries `block_lock_seconds` as its TTL so a crashed
   * holder frees the session on its own.
   * Laravel: StartSession blocking + Illuminate\Cache\Lock::block()
   */
  protected async acquireLock(): Promise<void> {
    if (!this.blocking() || this.lockHeld) {
      return;
    }

    const client = await this.redis();
    const id = this.getId();
    const lockSeconds = Math.max(1, Math.ceil(this.number('block_lock_seconds', DEFAULT_LOCK_SECONDS)));
    const deadline = Date.now() + Math.max(0, this.number('block_wait_seconds', DEFAULT_WAIT_SECONDS)) * 1000;

    for (;;) {
      const acquired = await client.set(this.lockKey(id), this.lockOwner, 'EX', lockSeconds, 'NX');

      if (acquired === 'OK') {
        this.lockHeld = true;
        this.lockedId = id;

        return;
      }

      if (Date.now() >= deadline) {
        throw new LockTimeoutException(
          `Unable to acquire the session lock for [${id}] within ` +
            `${this.number('block_wait_seconds', DEFAULT_WAIT_SECONDS)} second(s).`
        );
      }

      await this.sleep(this.retryMs());
    }
  }

  /**
   * Release the lock this store still holds, and only that lock: the script
   * deletes the key solely when the owner token matches, so a lock that
   * already expired (and was re-claimed by another request) survives. A
   * release Redis cannot hear about is bounded by the lock's own TTL.
   */
  protected async releaseLock(): Promise<void> {
    if (!this.lockHeld) {
      return;
    }

    this.lockHeld = false;
    const id = this.lockedId ?? this.getId();
    this.lockedId = null;

    try {
      const client = await this.redis();

      await client.eval(REDIS_SESSION_RELEASE_SCRIPT, 1, this.lockKey(id), this.lockOwner);
    } catch {
      // Redis went away mid-release; the lock TTL expires it on its own.
    }
  }

  /**
   * Whether concurrent requests on this session ID wait behind each other
   * Laravel: config('session.block')
   */
  protected blocking(): boolean {
    return this.config.block === true;
  }

  protected payloadKey(id: string): string {
    return `${this.keyPrefix}${id}`;
  }

  protected lockKey(id: string): string {
    return `${this.keyPrefix}lock:${id}`;
  }

  /**
   * Read a numeric lock setting, falling back when config omits or mangles it
   */
  protected number(key: string, fallback: number): number {
    const value = Number(this.config[key]);

    return Number.isFinite(value) ? value : fallback;
  }

  protected retryMs(): number {
    return Math.max(1, this.number('block_retry_ms', DEFAULT_RETRY_MS));
  }

  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
