/**
 * Cache Module
 *
 * A complete Laravel-compatible cache system for TypeScript.
 */

// Core
export { CacheManager } from './CacheManager';
export type { CacheConfig, StoreConfig, StoreFactory } from './CacheManager';
export { CacheServiceProvider } from './CacheServiceProvider';
export { CacheConnectionException } from './CacheConnectionException';
export { MissingMemcachedDependencyException, MEMCACHED_PACKAGE } from './MissingMemcachedDependencyException';
export { MissingDynamoDbDependencyException, DYNAMODB_PACKAGE } from './MissingDynamoDbDependencyException';
export { Repository } from './Repository';

// Rate limiting
export { RateLimiter, Limited } from './RateLimiter';
export type { RateLimiterCache, NamedLimiterCallback, NamedLimiterResult } from './RateLimiter';
export { RateLimiterServiceProvider } from './RateLimiterServiceProvider';
export { Limit } from './RateLimiting/Limit';
export type { LimitKeyResolver, LimitResponseCallback } from './RateLimiting/Limit';
export { Unlimited } from './RateLimiting/Unlimited';

// Contracts
export type { Store } from './Contracts/Store';
export type { RepositoryContract } from './Contracts/Repository';
export type { LockContract } from './Contracts/Lock';
export type { LockProvider, AtomicLockStore } from './Contracts/LockProvider';
export { isLockProvider } from './Contracts/LockProvider';
export type { CacheEventDispatcher } from './Contracts/EventDispatcher';

// Stores
export { ArrayStore } from './Stores/ArrayStore';
export { FileStore } from './Stores/FileStore';
export { DatabaseStore } from './Stores/DatabaseStore';
export { NullStore } from './Stores/NullStore';
export { RedisStore, REDIS_CACHE_LOCK_SCRIPT, REDIS_CACHE_RELEASE_SCRIPT } from './Stores/RedisStore';
export type { RedisClient, RedisStoreSource } from './Stores/RedisStore';
export {
  MemcachedStore,
  createMemcachedClient,
  isValidMemcachedKey,
  resetMemcachedClientPool,
  wrapMemjsClient,
  MEMCACHED_RES_SUCCESS,
  MEMCACHED_RES_FAILURE,
  MEMCACHED_RES_NOTSTORED,
  MEMCACHED_RES_NOTFOUND,
  MEMCACHED_MESSAGES,
  MEMCACHED_MAX_KEY_BYTES,
  MEMCACHED_ABSOLUTE_EXPIRATION_THRESHOLD,
} from './Stores/MemcachedStore';
export type {
  MemcachedClient,
  MemcachedResult,
  MemcachedStoreConfig,
  MemcachedStoreSource,
} from './Stores/MemcachedStore';
export {
  DynamoDBStore,
  createDynamoDbClient,
  isConditionalCheckFailure,
  isValidationFailure,
  DYNAMO_BATCH_SIZE,
  DYNAMO_MAX_ITEM_SIZE_BYTES,
  DYNAMO_MAX_KEY_BYTES,
  DYNAMO_FOREVER_SECONDS,
  DYNAMO_LOCK_DEFAULT_SECONDS,
} from './Stores/DynamoDBStore';
export type {
  DynamoDBStoreConfig,
  DynamoDBStoreSource,
  DynamoDbClientLike,
  DynamoDbItem,
  DynamoDbAttributeValue,
} from './Stores/DynamoDBStore';

// Locks
export { Lock } from './Locks/Lock';
export { CacheLock } from './Locks/CacheLock';
export { RedisLock } from './Locks/RedisLock';
export { MemcachedLock } from './Locks/MemcachedLock';
export { DynamoDbLock } from './Locks/DynamoDbLock';
export { LockTimeoutException } from './Locks/LockTimeoutException';

// Tags
export { TaggedCache } from './Tags/TaggedCache';
export type { TaggedCacheOptions } from './Tags/TaggedCache';
export { TagSet } from './Tags/TagSet';

// Events
export { CacheHit } from './Events/CacheHit';
export { CacheMissed } from './Events/CacheMissed';
export { KeyWritten } from './Events/KeyWritten';
export { KeyForgotten } from './Events/KeyForgotten';
export { CacheFlushed } from './Events/CacheFlushed';
