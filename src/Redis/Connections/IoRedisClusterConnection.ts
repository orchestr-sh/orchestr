/**
 * IoRedisClusterConnection
 *
 * Cluster Redis connection backed by ioredis' Cluster client, built from
 * the connection's node list. Normal commands and pipelines behave exactly
 * like the standalone wrapper; blocking pub/sub is rejected because Redis
 * cluster nodes only shard keys, not subscriptions.
 *
 * Mirrors Laravel's Illuminate\Redis\Connections\PhpRedisClusterConnection.
 */

import type { RedisCommandClient, RedisConnectionConfig } from '@/Redis/Contracts/RedisConnection';
import { RedisException } from '@/Redis/Exceptions/RedisException';
import { createIoRedisClusterClient, fixedClientFrom, type IoRedisClusterFactory } from '@/Redis/Support/ioRedisClient';
import { IoRedisConnection, type IoRedisConnectionOptions } from './IoRedisConnection';

export interface IoRedisClusterConnectionOptions extends IoRedisConnectionOptions {
  /** Custom cluster factory (Laravel: PhpRedisConnector::setClusterFactory) */
  clusterFactory?: IoRedisClusterFactory | null;
}

export class IoRedisClusterConnection extends IoRedisConnection {
  protected clusterFactory: IoRedisClusterFactory | null;

  constructor(
    config: RedisConnectionConfig = {},
    name: string = 'default',
    options: IoRedisClusterConnectionOptions = {}
  ) {
    const clusterFactory = options.clusterFactory ?? null;

    super(config, name, {
      ...options,
      // The cluster factory supersedes the standalone one.
      clientFactory: null,
      reconnectable: options.reconnectable ?? fixedClientFrom(config) === null,
    });

    this.clusterFactory = clusterFactory;
  }

  isCluster(): boolean {
    return true;
  }

  protected createClient(): Promise<RedisCommandClient> {
    return createIoRedisClusterClient(this.config, this.getName(), this.clusterFactory);
  }

  /**
   * Cluster connections do not support subscriber clients.
   */
  protected async duplicateClient(): Promise<never> {
    throw new RedisException(
      `Redis cluster connection [${this.getName()}] does not support subscriber connections. ` +
        'Subscribe through a standalone connection instead.'
    );
  }
}
