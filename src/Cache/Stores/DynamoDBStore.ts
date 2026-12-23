/**
 * DynamoDBStore
 *
 * DynamoDB-backed cache store using AWS SDK v3. Items carry the Laravel-
 * compatible attribute layout - a string key attribute, an S/N value
 * attribute (numbers stored as N so server-side counter arithmetic works),
 * and a numeric expiration attribute that every read, condition and counter
 * check evaluates before trusting the item, mirroring Illuminate\Cache\
 * DynamoDbStore's expires_at semantics.
 *
 * Counters (increment/decrement) run as a conditional update guarded by
 * attribute_exists AND an unexpired TTL, and a failed condition seeds the
 * counter through a conditional put - racing writers retry the update
 * inside a bounded window, the optimistic-retry loop DynamoDB counter
 * documentation prescribes. Validation failures (non-numeric payloads)
 * drop the key like the Redis store does.
 *
 * flush() scans and deletes the table in BatchWriteItem pages. Laravel
 * refuses to flush an entire table; this driver supports it deliberately
 * (the shared store contract requires flush) and scopes the scan to the
 * configured key prefix, so a table shared with another application keeps
 * its other entries. The scan still bills per-item read capacity.
 *
 * The AWS SDK is an optional peer dependency: `@aws-sdk/client-dynamodb`
 * is imported lazily the first time a live client is needed, a missing
 * install produces one actionable MissingDynamoDbDependencyException, and
 * `client` / `clientFactory` keep clients injectable for tests.
 *
 * Mirrors Laravel's Illuminate\Cache\DynamoDbStore.
 *
 * @example
 * ```typescript
 * // Injected client (tests / LocalStack doubles)
 * const store = new DynamoDBStore({ client: fake, table: 'cache' }, 'app_');
 *
 * // Live SDK client from Laravel-style credentials
 * const store = new DynamoDBStore({
 *   table: process.env.DYNAMODB_CACHE_TABLE ?? 'cache',
 *   region: 'us-east-1',
 *   key: process.env.AWS_ACCESS_KEY_ID,
 *   secret: process.env.AWS_SECRET_ACCESS_KEY,
 * }, 'app_');
 *
 * await store.put('key', 'value', 3600);
 * ```
 */

import { createHash } from 'crypto';
import type { LockContract } from '@/Cache/Contracts/Lock';
import type { AtomicLockStore, LockProvider } from '@/Cache/Contracts/LockProvider';
import type { Store } from '@/Cache/Contracts/Store';
import { CacheConnectionException } from '@/Cache/CacheConnectionException';
import { DynamoDbLock } from '@/Cache/Locks/DynamoDbLock';
import { MissingDynamoDbDependencyException } from '@/Cache/MissingDynamoDbDependencyException';

/** Minimal AttributeValue shape from the DynamoDB wire model */
export interface DynamoDbAttributeValue {
  S?: string;
  N?: string;
  BOOL?: boolean;
  [type: string]: unknown;
}

export type DynamoDbItem = Record<string, DynamoDbAttributeValue>;

/**
 * Structural subset of an AWS SDK v3 DynamoDBClient (convenience-call
 * style). Declaring it locally keeps the SDK a true optional dependency
 * and allows injecting test doubles with identical shapes.
 */
export interface DynamoDbClientLike {
  getItem(params: Record<string, any>): Promise<any>;
  batchGetItem(params: Record<string, any>): Promise<any>;
  putItem(params: Record<string, any>): Promise<any>;
  updateItem(params: Record<string, any>): Promise<any>;
  deleteItem(params: Record<string, any>): Promise<any>;
  batchWriteItem(params: Record<string, any>): Promise<any>;
  scan(params: Record<string, any>): Promise<any>;
  destroy?(): void;
}

/**
 * Store configuration: table and attribute naming, TTL metadata limits,
 * optimistic-retry pacing, and the client seams (injected client or a
 * factory replacing the lazy SDK connector).
 */
export interface DynamoDBStoreConfig {
  /** DynamoDB table holding the cache items (required) */
  table?: string;
  /** Attribute carrying the cache key (Laravel: 'key') */
  keyAttribute?: string;
  /** Attribute carrying the serialized value (Laravel: 'value') */
  valueAttribute?: string;
  /** Attribute carrying the UNIX expiration timestamp (Laravel: 'expires_at') */
  expirationAttribute?: string;
  /** Key prefix (the manager's cache.prefix lands here) */
  prefix?: string;
  /** Use strongly consistent reads (Laravel defaults to false) */
  consistentRead?: boolean;
  /** AWS region for the lazily created client */
  region?: string;
  /** Custom endpoint (LocalStack, DynamoDB Local, ...) */
  endpoint?: string;
  /** Static credentials: Laravel's key/secret config pair */
  key?: string;
  /** Static secret access key */
  secret?: string;
  /** Optional session token for temporary credentials */
  token?: string;
  /** SDK-shape credentials object, overriding key/secret/token */
  credentials?: Record<string, any> | (() => any);
  /** Extra DynamoDBClient constructor options */
  options?: Record<string, any>;
  /** Hard item-size guard in bytes (the service limit is 400KB) */
  maxItemSizeBytes?: number;
  /** Optimistic-retry window (ms) for counter and write conflicts */
  retryWindowMs?: number;
  /** Delay between optimistic retries (ms) */
  retryDelayMs?: number;
  /** Injected client - wins over everything else */
  client?: DynamoDbClientLike;
  /** Factory replacing the built-in AWS SDK connector (tests, custom clients) */
  clientFactory?: (config: DynamoDBStoreConfig) => DynamoDbClientLike | Promise<DynamoDbClientLike>;
}

/** Anything the constructor accepts: a config record or a bare client */
export type DynamoDBStoreSource = DynamoDbClientLike | DynamoDBStoreConfig | Record<string, any>;

/** Module name lives in a variable so bundlers keep the SDK optional */
const DYNAMODB_MODULE = '@aws-sdk/client-dynamodb';

/** Maximum keys/items per BatchGetItem / BatchWriteItem request (service limit) */
export const DYNAMO_BATCH_SIZE = 100;

/** Maximum size of a single DynamoDB item in bytes (service limit) */
export const DYNAMO_MAX_ITEM_SIZE_BYTES = 400 * 1024;

/** Maximum length of a string partition key in bytes (service limit) */
export const DYNAMO_MAX_KEY_BYTES = 2048;

/** Seconds an entry survives when stored "forever" (Laravel uses five years) */
export const DYNAMO_FOREVER_SECONDS = 5 * 365 * 24 * 60 * 60;

/** Default TTL for locks created without one, like Laravel's DynamoDbLock */
export const DYNAMO_LOCK_DEFAULT_SECONDS = 86400;

export class DynamoDBStore implements Store, LockProvider, AtomicLockStore {
  protected config: DynamoDBStoreConfig;
  protected prefix: string;
  protected table: string;
  protected keyAttribute: string;
  protected valueAttribute: string;
  protected expirationAttribute: string;

  /** Resolved client, or the promise building it (lazy, reused) */
  protected client: DynamoDbClientLike | null = null;
  protected clientPromise: Promise<DynamoDbClientLike> | null = null;
  /** Whether this store built (and therefore may close) the client */
  protected ownsClient: boolean = false;

  constructor(source: DynamoDBStoreSource = {}, tableOrPrefix?: string, prefix?: string) {
    if (isDynamoClient(source)) {
      this.config = {};
      this.table = typeof tableOrPrefix === 'string' ? tableOrPrefix : 'cache';
      this.prefix = prefix ?? '';
      this.client = source;
    } else {
      const config = (source ?? {}) as DynamoDBStoreConfig;

      this.config = config;
      this.table =
        (typeof tableOrPrefix === 'string' && tableOrPrefix !== '' ? tableOrPrefix : config.table) || 'cache';
      this.prefix = prefix ?? config.prefix ?? '';

      if (config.client) {
        this.client = config.client;
      }
    }

    this.keyAttribute = this.config.keyAttribute ?? 'key';
    this.valueAttribute = this.config.valueAttribute ?? 'value';
    this.expirationAttribute = this.config.expirationAttribute ?? 'expires_at';
  }

  // --- Store contract ---

  async get<T = any>(key: string): Promise<T | null> {
    const client = await this.getClient();

    const response = await this.attempt('GetItem', () =>
      client.getItem({
        TableName: this.table,
        ConsistentRead: this.config.consistentRead ?? false,
        Key: this.keyValue(this.prefixedKey(key)),
      })
    );

    const item = response?.Item as DynamoDbItem | undefined;

    if (!item || this.isExpired(item)) {
      return null;
    }

    return this.unserialize(item[this.valueAttribute]);
  }

  /**
   * BatchGetItem in service-size chunks. Expired items report null exactly
   * like a single get() would; keys the table never held simply stay null.
   */
  async many<T = any>(keys: string[]): Promise<Record<string, T | null>> {
    const result: Record<string, T | null> = {};

    for (const key of keys) {
      result[key] = null;
    }

    if (keys.length === 0) {
      return result;
    }

    const client = await this.getClient();
    const unique = Array.from(new Set(keys.map((key) => this.prefixedKey(key))));

    for (let offset = 0; offset < unique.length; offset += DYNAMO_BATCH_SIZE) {
      const chunk = unique.slice(offset, offset + DYNAMO_BATCH_SIZE);

      const response = await this.attempt('BatchGetItem', () =>
        client.batchGetItem({
          RequestItems: {
            [this.table]: {
              ConsistentRead: this.config.consistentRead ?? false,
              Keys: chunk.map((key) => this.keyValue(key)),
            },
          },
        })
      );

      const items = (response?.Responses?.[this.table] ?? []) as DynamoDbItem[];

      for (const item of items) {
        const fullKey = String(item[this.keyAttribute]?.S ?? '');
        const name = fullKey.startsWith(this.prefix) ? fullKey.slice(this.prefix.length) : fullKey;

        result[name] = this.isExpired(item) ? null : this.unserialize<T>(item[this.valueAttribute]);
      }
    }

    return result;
  }

  async put<T = any>(key: string, value: T, seconds: number): Promise<boolean> {
    const client = await this.getClient();
    const item = this.itemFor(key, value, seconds);

    this.assertFitsItemLimit(item);

    await this.attempt('PutItem', () => client.putItem({ TableName: this.table, Item: item }));

    return true;
  }

  async putMany<T = any>(values: Record<string, T>, seconds: number): Promise<boolean> {
    const entries = Object.entries(values);

    if (entries.length === 0) {
      return true;
    }

    await this.batchWrite(entries.map(([key, value]) => ({ PutRequest: { Item: this.itemFor(key, value, seconds) } })));

    return true;
  }

  /**
   * BatchWriteItem in service-size chunks. Throughput throttling hands work
   * back as UnprocessedItems instead of failing the request; the loop
   * re-offers it until the retry window says stop, so a busy table never
   * silently loses writes.
   */
  protected async batchWrite(requests: Array<Record<string, any>>): Promise<void> {
    const client = await this.getClient();

    for (let offset = 0; offset < requests.length; offset += DYNAMO_BATCH_SIZE) {
      let pending = requests.slice(offset, offset + DYNAMO_BATCH_SIZE);
      const startedAt = Date.now();

      while (pending.length > 0) {
        const response = await this.attempt('BatchWriteItem', () =>
          client.batchWriteItem({ RequestItems: { [this.table]: pending } })
        );

        const unprocessed = (response?.UnprocessedItems?.[this.table] ?? []) as Array<Record<string, any>>;

        if (unprocessed.length === 0) {
          break;
        }

        if (Date.now() - startedAt >= this.retryWindowMs()) {
          throw new CacheConnectionException(
            'dynamodb',
            'BatchWriteItem',
            new Error(`${unprocessed.length} item(s) were still unprocessed after ${this.retryWindowMs()}ms`)
          );
        }

        await this.sleep(this.retryDelayMs());
        pending = unprocessed;
      }
    }
  }

  /**
   * Atomic add: a conditional put that succeeds only when the key is absent
   * or its stored expiration has passed (Laravel's add semantics).
   */
  async add<T = any>(key: string, value: T, seconds: number): Promise<boolean> {
    const client = await this.getClient();

    try {
      await client.putItem({
        TableName: this.table,
        Item: this.itemFor(key, value, seconds),
        ConditionExpression: 'attribute_not_exists(#key) OR #expires_at < :now',
        ExpressionAttributeNames: { '#key': this.keyAttribute, '#expires_at': this.expirationAttribute },
        ExpressionAttributeValues: { ':now': { N: String(this.currentTime()) } },
      });

      return true;
    } catch (error) {
      if (isConditionalCheckFailure(error)) {
        return false;
      }

      throw this.mapError('PutItem', error);
    }
  }

  async increment(key: string, value: number = 1): Promise<number | boolean> {
    return this.count(key, value);
  }

  async decrement(key: string, value: number = 1): Promise<number | boolean> {
    return this.count(key, -value, 0);
  }

  async forever<T = any>(key: string, value: T): Promise<boolean> {
    return this.put(key, value, DYNAMO_FOREVER_SECONDS);
  }

  /**
   * Conditional delete so a missing key reports false the way the shared
   * store contract expects (Laravel's deleteItem is unconditional and
   * always true; the condition costs the same single request).
   */
  async forget(key: string): Promise<boolean> {
    const client = await this.getClient();

    try {
      await client.deleteItem({
        TableName: this.table,
        Key: this.keyValue(this.prefixedKey(key)),
        ConditionExpression: 'attribute_exists(#key)',
        ExpressionAttributeNames: { '#key': this.keyAttribute },
      });

      return true;
    } catch (error) {
      if (isConditionalCheckFailure(error)) {
        return false;
      }

      throw this.mapError('DeleteItem', error);
    }
  }

  /**
   * Scan + batched deletes, scoped to this store's key prefix. See the
   * class docblock for the capacity warning; a huge hot table deserves a
   * scheduled job rather than an inline flush.
   */
  async flush(): Promise<boolean> {
    const client = await this.getClient();
    let startKey: Record<string, any> | undefined;

    do {
      const response = await this.attempt('Scan', () =>
        client.scan({
          TableName: this.table,
          ...(startKey ? { ExclusiveStartKey: startKey } : {}),
          ...(this.prefix === ''
            ? {}
            : {
                FilterExpression: 'begins_with(#key, :prefix)',
                ExpressionAttributeNames: { '#key': this.keyAttribute },
                ExpressionAttributeValues: { ':prefix': { S: this.prefix } },
              }),
        })
      );

      const items = (response?.Items ?? []) as DynamoDbItem[];

      if (items.length > 0) {
        await this.batchWrite(
          items.map((item) => ({ DeleteRequest: { Key: { [this.keyAttribute]: item[this.keyAttribute] } } }))
        );
      }

      startKey = response?.LastEvaluatedKey;
    } while (startKey);

    return true;
  }

  /**
   * Remaining lifetime in seconds: -2 for missing/expired entries (raw
   * Redis-style semantics), and the full horizon for forever entries.
   */
  async ttl(key: string): Promise<number> {
    const client = await this.getClient();

    const response = await this.attempt('GetItem', () =>
      client.getItem({
        TableName: this.table,
        ConsistentRead: this.config.consistentRead ?? false,
        Key: this.keyValue(this.prefixedKey(key)),
      })
    );

    const item = response?.Item as DynamoDbItem | undefined;

    if (!item || this.isExpired(item)) {
      return -2;
    }

    const expiresAt = Number(item[this.expirationAttribute]?.N ?? '');

    if (!Number.isFinite(expiresAt)) {
      return -1;
    }

    return Math.max(0, expiresAt - this.currentTime());
  }

  getPrefix(): string {
    return this.prefix;
  }

  setPrefix(prefix: string): void {
    this.prefix = prefix;
  }

  getTable(): string {
    return this.table;
  }

  // --- LockProvider / AtomicLockStore ---

  /**
   * Get an atomic lock for the given name
   */
  lock(name: string, seconds: number = 0, owner?: string): LockContract {
    return new DynamoDbLock(this, name, seconds, owner);
  }

  /**
   * Restore a lock instance using the original owner identifier
   */
  restoreLock(name: string, owner: string): LockContract {
    return new DynamoDbLock(this, name, 0, owner);
  }

  /**
   * Atomic acquisition through the conditional add; when the row exists the
   * owner check plus TTL refresh (Laravel's refreshIfOwned) decides whether
   * this caller already holds the lock, so expired locks can never be
   * double-claimed and re-acquisition by the holder succeeds safely.
   */
  async acquireLock(name: string, seconds: number, owner: string): Promise<boolean> {
    const ttl = seconds > 0 ? seconds : DYNAMO_LOCK_DEFAULT_SECONDS;

    if (await this.add(name, owner, ttl)) {
      return true;
    }

    return this.refreshIfOwned(name, owner, ttl);
  }

  /**
   * Release the lock only when still owned by the given owner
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
   * Read the raw owner value currently holding the lock
   */
  async getLockOwner(name: string): Promise<string | null> {
    const owner = await this.get<string>(name);

    return typeof owner === 'string' ? owner : null;
  }

  /**
   * Atomically extend the expiration of a key, but only while the stored
   * owner matches and the item has not expired (mirrors Laravel's
   * DynamoDbStore::refreshIfOwned).
   */
  async refreshIfOwned(key: string, expectedOwner: string, seconds: number): Promise<boolean> {
    const client = await this.getClient();

    try {
      await client.updateItem({
        TableName: this.table,
        Key: this.keyValue(this.prefixedKey(key)),
        ConditionExpression: 'attribute_exists(#key) AND #value = :owner AND #expires_at > :now',
        UpdateExpression: 'SET #expires_at = :expires_at',
        ExpressionAttributeNames: {
          '#key': this.keyAttribute,
          '#value': this.valueAttribute,
          '#expires_at': this.expirationAttribute,
        },
        ExpressionAttributeValues: {
          ':owner': this.valueFor(expectedOwner),
          ':now': { N: String(this.currentTime()) },
          ':expires_at': { N: String(this.toTimestamp(seconds)) },
        },
      });

      return true;
    } catch (error) {
      if (isConditionalCheckFailure(error)) {
        return false;
      }

      throw this.mapError('UpdateItem', error);
    }
  }

  // --- Client access ---

  /**
   * The resolved client, connecting lazily once through the configured
   * factory; the AWS SDK is only imported when this actually runs.
   */
  async getClient(): Promise<DynamoDbClientLike> {
    if (this.client) {
      return this.client;
    }

    if (!this.clientPromise) {
      this.clientPromise = createDynamoDbClient(this.config).then(
        (client) => {
          this.client = client;
          this.ownsClient = client !== this.config.client;

          return client;
        },
        (error) => {
          // A failed connect is retryable at the caller level; drop the
          // memo so a later attempt (or fixed credentials) can succeed.
          this.clientPromise = null;

          throw error;
        }
      );
    }

    return this.clientPromise;
  }

  /**
   * Laravel-parity client accessor
   */
  async getDynamo(): Promise<DynamoDbClientLike> {
    return this.getClient();
  }

  /**
   * Close the client, but only when this store built it
   */
  async disconnect(): Promise<void> {
    const client = this.client;

    if (!client || !this.ownsClient) {
      return;
    }

    this.client = null;
    this.clientPromise = null;

    if (typeof client.destroy === 'function') {
      client.destroy();
    }
  }

  // --- Internals ---

  /**
   * Optimistic counter loop: conditional update first, conditional seed on
   * a failed condition, retry against raced writers inside the configured
   * window, and non-numeric payloads dropped like RedisStore does.
   */
  protected async count(key: string, delta: number, seed: number = delta): Promise<number | boolean> {
    const client = await this.getClient();
    const amount = Math.abs(delta);
    const startedAt = Date.now();

    for (;;) {
      try {
        const response = await client.updateItem({
          TableName: this.table,
          Key: this.keyValue(this.prefixedKey(key)),
          ConditionExpression: 'attribute_exists(#key) AND #expires_at > :now',
          UpdateExpression: delta >= 0 ? 'SET #value = #value + :amount' : 'SET #value = #value - :amount',
          ExpressionAttributeNames: {
            '#key': this.keyAttribute,
            '#value': this.valueAttribute,
            '#expires_at': this.expirationAttribute,
          },
          ExpressionAttributeValues: {
            ':now': { N: String(this.currentTime()) },
            ':amount': { N: String(amount) },
          },
          ReturnValues: 'UPDATED_NEW',
        });

        return Number(response?.Attributes?.[this.valueAttribute]?.N ?? seed);
      } catch (error) {
        if (isConditionalCheckFailure(error)) {
          // Missing or expired counter: seed it atomically. A lost seed
          // race means someone else just created it - try again.
          try {
            await client.putItem({
              TableName: this.table,
              Item: this.itemFor(key, seed, DYNAMO_FOREVER_SECONDS),
              ConditionExpression: 'attribute_not_exists(#key) OR #expires_at < :now',
              ExpressionAttributeNames: { '#key': this.keyAttribute, '#expires_at': this.expirationAttribute },
              ExpressionAttributeValues: { ':now': { N: String(this.currentTime()) } },
            });

            return seed;
          } catch (seedError) {
            if (isConditionalCheckFailure(seedError) && Date.now() - startedAt < this.retryWindowMs()) {
              await this.sleep(this.retryDelayMs());
              continue;
            }

            throw this.mapError('PutItem', seedError);
          }
        }

        if (isValidationFailure(error)) {
          // A non-numeric payload cannot be counted; drop the key so the
          // next attempt starts fresh (mirrors Laravel's RedisStore).
          await this.forget(key);
          return false;
        }

        throw this.mapError('UpdateItem', error);
      }
    }
  }

  /**
   * Full item shape for a key/value/TTL triple, Laravel-compatible
   */
  protected itemFor(key: string, value: any, seconds: number): DynamoDbItem {
    return {
      [this.keyAttribute]: { S: this.prefixedKey(key) },
      [this.valueAttribute]: this.valueFor(value),
      [this.expirationAttribute]: { N: String(this.toTimestamp(seconds)) },
    };
  }

  /**
   * Laravel's type()/serialize() pair: numbers ride the N type so server
   * side arithmetic works, everything else is JSON in an S attribute.
   */
  protected valueFor(value: any): DynamoDbAttributeValue {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return { N: String(value) };
    }

    return { S: JSON.stringify(value) };
  }

  protected unserialize<T = any>(attribute: DynamoDbAttributeValue | undefined): T | null {
    if (!attribute) {
      return null;
    }

    if (typeof attribute.N === 'string') {
      return Number(attribute.N) as unknown as T;
    }

    if (typeof attribute.S === 'string') {
      try {
        return JSON.parse(attribute.S) as T;
      } catch {
        return attribute.S as unknown as T;
      }
    }

    return null;
  }

  protected keyValue(prefixed: string): Record<string, DynamoDbAttributeValue> {
    return { [this.keyAttribute]: { S: prefixed } };
  }

  /**
   * Prefixed key, digesting names that exceed the partition-key limit so an
   * over-long cache key degrades to a miss instead of a request error.
   * Laravel-compatible names stay byte-for-byte identical.
   */
  protected prefixedKey(key: string): string {
    const prefixed = `${this.prefix}${key}`;

    if (Buffer.byteLength(prefixed) <= DYNAMO_MAX_KEY_BYTES) {
      return prefixed;
    }

    return `${this.prefix}${createHash('sha256').update(prefixed).digest('hex')}`;
  }

  /**
   * Expiration metadata: positive TTLs land on an absolute UNIX timestamp,
   * zero/negative ones on "now" (already expired), exactly like Laravel's
   * toTimestamp; forever() passes the five-year horizon instead.
   */
  protected toTimestamp(seconds: number): number {
    return seconds > 0 ? this.currentTime() + Math.ceil(seconds) : this.currentTime();
  }

  protected isExpired(item: DynamoDbItem, now: number = this.currentTime()): boolean {
    const expires = Number(item[this.expirationAttribute]?.N ?? '');

    return Number.isFinite(expires) && now >= expires;
  }

  /**
   * Guard before the round trip: the service rejects >400KB items with a
   * provisioned-size error anyway, but a local message beats an opaque one.
   */
  protected assertFitsItemLimit(item: DynamoDbItem): void {
    const limit = this.config.maxItemSizeBytes ?? DYNAMO_MAX_ITEM_SIZE_BYTES;

    if (limit <= 0) {
      return;
    }

    let size = 0;

    for (const [name, attribute] of Object.entries(item)) {
      size += Buffer.byteLength(name) + Buffer.byteLength(JSON.stringify(attribute));
    }

    if (size > limit) {
      throw new CacheConnectionException(
        'dynamodb',
        'PutItem',
        new Error(`item size (${size} bytes) exceeds the configured limit (${limit} bytes)`)
      );
    }
  }

  protected currentTime(): number {
    return Math.floor(Date.now() / 1000);
  }

  protected retryWindowMs(): number {
    const value = Number(this.config.retryWindowMs);

    return Number.isFinite(value) && value >= 0 ? value : 1000;
  }

  protected retryDelayMs(): number {
    const value = Number(this.config.retryDelayMs);

    return Number.isFinite(value) && value >= 0 ? value : 25;
  }

  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Run a client request, mapping failures onto framework cache
   * exceptions - conditional and validation outcomes are business
   * signals the callers handle, everything else (auth, network, throttling
   * beyond retries) propagates as an actionable error.
   */
  protected async attempt<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw this.mapError(operation, error);
    }
  }

  protected mapError(operation: string, error: unknown): Error {
    if (error instanceof CacheConnectionException || error instanceof MissingDynamoDbDependencyException) {
      return error as Error;
    }

    if (isConditionalCheckFailure(error) || isValidationFailure(error)) {
      return error instanceof Error ? error : new Error(String(error));
    }

    return new CacheConnectionException('dynamodb', operation, error);
  }
}

/**
 * Whether the value looks like an injectable client rather than a config record
 */
function isDynamoClient(source: DynamoDBStoreSource | undefined | null): source is DynamoDbClientLike {
  const candidate = source as Partial<DynamoDbClientLike> | undefined;

  return typeof candidate?.getItem === 'function' && typeof candidate?.putItem === 'function';
}

/**
 * Build a client for the given configuration: the injected factory first,
 * a lazily imported AWS SDK v3 DynamoDBClient last. A missing install
 * produces one actionable MissingDynamoDbDependencyException.
 */
export async function createDynamoDbClient(config: DynamoDBStoreConfig = {}): Promise<DynamoDbClientLike> {
  if (config.client) {
    return config.client;
  }

  if (config.clientFactory) {
    return await config.clientFactory(config);
  }

  let module: any;

  try {
    module = await import(DYNAMODB_MODULE);
  } catch (error) {
    throw new MissingDynamoDbDependencyException(undefined, { cause: error });
  }

  const DynamoDBClient = module?.DynamoDBClient ?? module?.default?.DynamoDBClient;

  if (typeof DynamoDBClient !== 'function') {
    throw new MissingDynamoDbDependencyException(
      `The installed '${DYNAMODB_MODULE}' package does not export a usable DynamoDBClient.`
    );
  }

  const clientConfig: Record<string, any> = {
    region: config.region ?? 'us-east-1',
    ...config.options,
  };

  if (config.endpoint) {
    clientConfig.endpoint = config.endpoint;
  }

  const credentials = resolveCredentials(config);

  if (credentials !== undefined) {
    clientConfig.credentials = credentials;
  }

  return new DynamoDBClient(clientConfig) as DynamoDbClientLike;
}

/**
 * Normalise Laravel-style key/secret/token config (or an explicit SDK
 * credentials object/provider) into the SDK shape; absence falls back to
 * the SDK's default credential chain.
 */
function resolveCredentials(config: DynamoDBStoreConfig): Record<string, any> | (() => any) | undefined {
  if (config.credentials !== undefined && config.credentials !== null) {
    return config.credentials;
  }

  if (config.key && config.secret) {
    return {
      accessKeyId: config.key,
      secretAccessKey: config.secret,
      ...(config.token ? { sessionToken: config.token } : {}),
    };
  }

  return undefined;
}

/**
 * Whether an SDK error reports a failed conditional expression - the
 * DynamoDB signal for "someone else won the race" (Laravel matches the
 * same substring on the message).
 */
export function isConditionalCheckFailure(error: unknown): boolean {
  const candidate = error as { name?: string; message?: string } | null;
  const text = `${candidate?.name ?? ''} ${candidate?.message ?? ''}`;

  return text.includes('ConditionalCheckFailed');
}

/**
 * Whether an SDK error reports an item-shape problem (non-numeric payload
 * under a counter operation), the DynamoDB counterpart of a Redis
 * "value is not an integer" failure.
 */
export function isValidationFailure(error: unknown): boolean {
  const candidate = error as { name?: string; message?: string } | null;
  const text = `${candidate?.name ?? ''} ${candidate?.message ?? ''}`;

  return /ValidationException|parameter values were invalid|should be of type N|non-?numeric/i.test(text);
}
