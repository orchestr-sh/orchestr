/**
 * IoRedisConnection
 *
 * Standalone Redis connection backed by an ioredis-compatible client. The
 * client itself is created lazily on the first command, so resolving a
 * connection never touches the optional ioredis dependency; the manager
 * hands out proxied instances of this class (RedisConnection shape).
 *
 * Mirrors Laravel's Illuminate\Redis\Connections\PhpRedisConnection for
 * the Node ecosystem.
 */

import type { RedisCommandClient, RedisConnectionConfig } from '@/Redis/Contracts/RedisConnection';
import { createIoRedisClient, fixedClientFrom, type IoRedisClientFactory } from '@/Redis/Support/ioRedisClient';
import { Connection, type ConnectionOptions } from './Connection';

export interface IoRedisConnectionOptions extends ConnectionOptions {
  /** Custom client factory (Laravel: PhpRedisConnector::setClientFactory) */
  clientFactory?: IoRedisClientFactory | null;
}

export class IoRedisConnection extends Connection {
  protected clientFactory: IoRedisClientFactory | null;

  constructor(config: RedisConnectionConfig = {}, name: string = 'default', options: IoRedisConnectionOptions = {}) {
    super(config, name, {
      ...options,
      // A fixed client cannot be rebuilt; retrying would reuse the same
      // (dead) instance, so lost-connection recovery only applies to
      // connections that can mint a fresh client.
      reconnectable: options.reconnectable ?? fixedClientFrom(config) === null,
    });

    this.clientFactory = options.clientFactory ?? null;
  }

  /**
   * Resolve the standalone client: pre-built instance, custom factory, or
   * the ioredis package loaded on demand.
   */
  protected createClient(): Promise<RedisCommandClient> {
    return createIoRedisClient(this.config, this.clientFactory, this.getName());
  }
}
