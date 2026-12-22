/**
 * Redis Connector Contract
 *
 * A connector turns one connection configuration into a resolved
 * connection object, mirroring Illuminate\Redis\Connectors\ConnectorInterface.
 * Where Laravel passes the raw options array, this port keeps the name so
 * connections can stamp it for events and logging.
 */

import type { RedisConnection, RedisConnectionConfig } from './RedisConnection';

export interface RedisConnector {
  /** Build a standalone connection from one configuration block */
  connect(config: RedisConnectionConfig, name: string): RedisConnection;
  /** Build a cluster connection from a configuration carrying `nodes`/`servers` */
  cluster(config: RedisConnectionConfig, name: string): RedisConnection;
}
