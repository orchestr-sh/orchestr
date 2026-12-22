/**
 * CommandFailed Event
 *
 * Dispatched when a Redis command throws. Listeners (cache/queue
 * integrations, telemetry) can classify the failure with
 * causedByLostConnection() to decide whether the operation is retryable.
 *
 * Mirrors Laravel's Illuminate\Redis\Events\CommandFailed.
 */

import type { RedisConnection } from '@/Redis/Contracts/RedisConnection';
import { Event } from '@/Events/Event';

export class CommandFailed extends Event {
  /**
   * Properties excluded from serialization: the connection object (with
   * its configuration) must never end up in a queue payload or broadcast.
   */
  protected static readonly serializable: string[] = ['redisConnection'];

  constructor(
    public readonly command: string,
    public readonly parameters: any[],
    public readonly exception: unknown,
    public readonly redisConnection: RedisConnection | null = null
  ) {
    super();
  }

  /**
   * The name of the connection the command ran on
   */
  get connectionName(): string {
    return this.redisConnection ? this.redisConnection.getName() : 'default';
  }
}
