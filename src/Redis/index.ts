/**
 * Redis Module
 *
 * The shared Redis connection service (Illuminate\Redis parity): a manager
 * that resolves named, lazily-created connections; connection wrappers
 * that proxy commands with CommandExecuted events, pipelines,
 * transactions, Lua evaluation, and pub/sub; connectors that turn
 * configuration into ioredis clients; and the service provider binding it
 * all as the `redis` application service.
 */

// Core
export { RedisManager, REDIS_DEFAULTS } from './RedisManager';
export type { RedisConfig, RedisConnectionCreator, RedisManagerOptions } from './RedisManager';
export { RedisServiceProvider } from './RedisServiceProvider';

// Contracts
export { isRedisConnection, isRedisConnectionResolver } from './Contracts/RedisConnection';
export type {
  RedisCommandClient,
  RedisClusterNode,
  RedisConnection,
  RedisConnectionConfig,
  RedisConnectionResolver,
  RedisMessageListener,
  RedisPatternListener,
} from './Contracts/RedisConnection';
export type { RedisConnector } from './Contracts/RedisConnector';
export type { RedisEventDispatcher } from './Contracts/EventDispatcher';

// Connections
export { Connection } from './Connections/Connection';
export type { ConnectionOptions } from './Connections/Connection';
export { IoRedisConnection } from './Connections/IoRedisConnection';
export type { IoRedisConnectionOptions } from './Connections/IoRedisConnection';
export { IoRedisClusterConnection } from './Connections/IoRedisClusterConnection';
export type { IoRedisClusterConnectionOptions } from './Connections/IoRedisClusterConnection';

// Connectors
export { IoRedisConnector } from './Connectors/IoRedisConnector';
export type { IoRedisConnectorOptions } from './Connectors/IoRedisConnector';

// Events
export { CommandExecuted } from './Events/CommandExecuted';
export { CommandFailed } from './Events/CommandFailed';

// Exceptions
export { RedisException } from './Exceptions/RedisException';
export { MissingRedisDependencyException } from './Exceptions/MissingRedisDependencyException';
export { UnsupportedRedisClientException } from './Exceptions/UnsupportedRedisClientException';

// Support
export {
  buildIoRedisClientOptions,
  createIoRedisClient,
  createIoRedisClusterClient,
  fixedClientFrom,
  normalizeClusterNodes,
} from './Support/ioRedisClient';
export type { IoRedisClientFactory, IoRedisClusterFactory } from './Support/ioRedisClient';
export { causedByLostConnection, isRetryableRedisCommand, REDIS_RETRYABLE_COMMANDS } from './Support/lostConnections';
export { collectSecrets, sanitizeCommandParameters } from './Support/commandEvents';
export type { CommandEventOptions, SanitizeOptions } from './Support/commandEvents';
export { loadIoRedis } from './Support/loadIoRedis';
export type { IoRedisModule } from './Support/loadIoRedis';
