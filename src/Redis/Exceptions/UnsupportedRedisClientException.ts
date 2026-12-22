/**
 * UnsupportedRedisClientException
 *
 * Thrown when a connection asks for a Redis client library the manager
 * cannot resolve - e.g. `client: 'predis'` with no matching extend() driver.
 */

import { RedisException } from './RedisException';

export class UnsupportedRedisClientException extends RedisException {
  constructor(client: string, available: string[]) {
    super(
      `Redis client [${client}] is not supported. Available clients: ${available.join(', ')}. ` +
        'Register a custom connection driver with manager.extend().'
    );
  }
}
