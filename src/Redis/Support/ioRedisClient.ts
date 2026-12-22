/**
 * ioredis client construction
 *
 * Turns one Laravel-shaped Redis connection configuration into ioredis
 * constructor arguments. Everything here is lazy: the optional `ioredis`
 * module is only resolved when a real client is asked for, and custom
 * factories (Laravel's PhpRedisConnector::setClientFactory equivalent) let
 * applications - and tests - build clients without ioredis at all.
 */

import type { RedisClusterNode, RedisCommandClient, RedisConnectionConfig } from '@/Redis/Contracts/RedisConnection';
import { RedisException } from '@/Redis/Exceptions/RedisException';
import { loadIoRedis } from './loadIoRedis';

/**
 * Factory hook: build a standalone client from the resolved options.
 * Laravel's PhpRedisConnector hands its factory the configuration and the
 * connection name; both are passed through here.
 */
export type IoRedisClientFactory = (
  options: Record<string, any>,
  config: RedisConnectionConfig,
  name: string
) => RedisCommandClient | Promise<RedisCommandClient>;

/**
 * Factory hook: build a cluster client from normalized nodes + options.
 */
export type IoRedisClusterFactory = (
  nodes: Array<{ host: string; port: number }>,
  options: Record<string, any>,
  config: RedisConnectionConfig,
  name: string
) => RedisCommandClient | Promise<RedisCommandClient>;

/**
 * A pre-built client carried by a configuration (`client` given an object,
 * or `client_instance`). Returned as-is; ioredis is never loaded.
 */
export function fixedClientFrom(config: RedisConnectionConfig | undefined): RedisCommandClient | null {
  if (!config) {
    return null;
  }

  if (config.client_instance && typeof config.client_instance === 'object') {
    return config.client_instance as RedisCommandClient;
  }

  if (config.client && typeof config.client === 'object') {
    return config.client as RedisCommandClient;
  }

  return null;
}

/**
 * Map a connection configuration onto ioredis RedisOptions. Laravel
 * spellings (`database`, `prefix`, `timeout` in seconds, ...) are converted,
 * `parameters` passes through like url-query parameters, and `options` is
 * merged last so callers keep full control.
 */
export function buildIoRedisClientOptions(config: RedisConnectionConfig): Record<string, any> {
  const options: Record<string, any> = {};

  if (config.host) {
    options.host = config.host;
  }

  if (config.port !== undefined && config.port !== null && config.port !== '') {
    options.port = Number(config.port);
  }

  if (config.username) {
    options.username = config.username;
  }

  if (config.password) {
    options.password = config.password;
  }

  const database = config.database ?? config.db;

  if (database !== undefined && database !== null && database !== '') {
    options.db = Number(database);
  }

  if (config.prefix) {
    options.keyPrefix = config.prefix;
  }

  // Laravel expresses timeouts in seconds; ioredis in milliseconds.
  if (config.timeout) {
    options.connectTimeout = Math.round(Number(config.timeout) * 1000);
  }

  const readTimeout = config.read_timeout ?? config.read_write_timeout;

  if (readTimeout) {
    options.commandTimeout = Math.round(Number(readTimeout) * 1000);
  }

  if (config.retry_interval !== undefined && config.retry_interval !== null) {
    const interval = Math.max(1, Math.round(Number(config.retry_interval) * 1000));
    options.retryStrategy = () => interval;
  }

  if (config.tls === true || config.scheme === 'tls') {
    options.tls = {};
  }

  if (config.parameters && typeof config.parameters === 'object') {
    Object.assign(options, config.parameters);
  }

  if (config.options && typeof config.options === 'object') {
    Object.assign(options, config.options);
  }

  return options;
}

/**
 * Normalize cluster node entries: `host:port` strings or objects.
 */
export function normalizeClusterNodes(nodes: RedisClusterNode[] | undefined): Array<{ host: string; port: number }> {
  return (nodes ?? []).map((node) => {
    if (typeof node === 'string') {
      const [host, port] = node.split(':');

      if (!host || !port) {
        throw new RedisException(`Redis cluster node [${node}] must be in host:port form.`);
      }

      return { host, port: Number(port) };
    }

    if (!node || !node.host || node.port === undefined) {
      throw new RedisException('Redis cluster nodes need a host and a port.');
    }

    return { host: node.host, port: Number(node.port) };
  });
}

/**
 * Create the standalone ioredis client described by a configuration.
 */
export async function createIoRedisClient(
  config: RedisConnectionConfig,
  clientFactory?: IoRedisClientFactory | null,
  name: string = 'default'
): Promise<RedisCommandClient> {
  const fixed = fixedClientFrom(config);

  if (fixed) {
    return fixed;
  }

  const options = buildIoRedisClientOptions(config);

  if (clientFactory) {
    return await clientFactory(options, config, name);
  }

  const ioredis = await loadIoRedis();

  // ioredis takes a redis:// url as its first positional argument, with
  // option overrides behind it - matching Laravel's url support.
  return typeof config.url === 'string' && config.url !== ''
    ? new ioredis.Redis(config.url, options)
    : new ioredis.Redis(options);
}

/**
 * Create the ioredis Cluster client described by a configuration. Auth,
 * TLS, and key prefixing live in `redisOptions`; everything else
 * (scaleReads, clusterRetryStrategy, ...) is passed through options.
 */
export async function createIoRedisClusterClient(
  config: RedisConnectionConfig,
  name: string,
  clusterFactory?: IoRedisClusterFactory | null
): Promise<RedisCommandClient> {
  const fixed = fixedClientFrom(config);

  if (fixed) {
    return fixed;
  }

  const nodes = normalizeClusterNodes(config.nodes ?? config.servers);

  if (nodes.length === 0) {
    throw new RedisException(
      `Redis cluster connection [${name}] has no nodes. Set the connection's "nodes" to a list of host:port entries.`
    );
  }

  const { host: _host, port: _port, db: _db, ...clientOptions } = buildIoRedisClientOptions(config);
  const redisOptions = { ...(config.parameters ?? {}), ...clientOptions };

  const options: Record<string, any> = {
    redisOptions,
    ...(config.parameters ?? {}),
    ...(config.options ?? {}),
  };

  if (clusterFactory) {
    return await clusterFactory(nodes, options, config, name);
  }

  const ioredis = await loadIoRedis();

  return new ioredis.Cluster(nodes, options);
}
