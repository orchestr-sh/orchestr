/**
 * IoRedisConnector
 *
 * Builds Redis connection wrappers from configuration, mirroring
 * Illuminate\Redis\Connectors\PhpRedisConnector. It is the single place
 * that knows how the optional ioredis package is turned into clients, so
 * every Redis-backed feature (cache, queues, and later sessions, locks,
 * and rate limiters) shares one resolution path - including the actionable
 * failure when ioredis is missing.
 *
 * Custom factories stand in for the package: `clientFactory` replaces the
 * standalone Redis constructor, `clusterFactory` the Cluster constructor
 * (Laravel's PhpRedisConnector::setClientFactory / setClusterFactory).
 */

import type { RedisEventDispatcher } from '@/Redis/Contracts/EventDispatcher';
import type { RedisConnectionConfig, RedisConnection } from '@/Redis/Contracts/RedisConnection';
import type { RedisConnector } from '@/Redis/Contracts/RedisConnector';
import type { CommandEventOptions } from '@/Redis/Support/commandEvents';
import type { IoRedisClientFactory, IoRedisClusterFactory } from '@/Redis/Support/ioRedisClient';
import { IoRedisClusterConnection } from '@/Redis/Connections/IoRedisClusterConnection';
import { IoRedisConnection } from '@/Redis/Connections/IoRedisConnection';

export interface IoRedisConnectorOptions extends CommandEventOptions {
  dispatcher?: RedisEventDispatcher | null;
  clientFactory?: IoRedisClientFactory | null;
  clusterFactory?: IoRedisClusterFactory | null;
}

export class IoRedisConnector implements RedisConnector {
  protected clientFactory: IoRedisClientFactory | null;
  protected clusterFactory: IoRedisClusterFactory | null;

  constructor(protected options: IoRedisConnectorOptions = {}) {
    this.clientFactory = options.clientFactory ?? null;
    this.clusterFactory = options.clusterFactory ?? null;
  }

  /**
   * Create a standalone connection for one configuration block.
   */
  connect(config: RedisConnectionConfig, name: string): RedisConnection {
    return new IoRedisConnection(config, name, this.connectionOptions()).proxy();
  }

  /**
   * Create a cluster connection for one configuration block (nodes live
   * under `nodes` or Laravel's `servers`).
   */
  cluster(config: RedisConnectionConfig, name: string): RedisConnection {
    return new IoRedisClusterConnection(config, name, {
      ...this.connectionOptions(),
      clusterFactory: this.clusterFactory,
    }).proxy();
  }

  protected connectionOptions() {
    return {
      dispatcher: this.options.dispatcher ?? null,
      includePayloads: this.options.includePayloads,
      maxParameters: this.options.maxParameters,
      maxParameterLength: this.options.maxParameterLength,
      clientFactory: this.clientFactory,
    };
  }
}
