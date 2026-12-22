/**
 * CommandExecuted Event
 *
 * Dispatched after a Redis command runs, carrying the command, its
 * event-safe parameters, the duration in milliseconds, and the
 * connection. The parameters are bounded by the connection's event
 * sanitisation: configured credentials never appear, and payload values
 * are masked unless the connection was told to log them.
 *
 * Mirrors Laravel's Illuminate\Redis\Events\CommandExecuted (whose
 * connection member is named redisConnection, keeping Event's own
 * queue-connection property free).
 */

import type { RedisConnection } from '@/Redis/Contracts/RedisConnection';
import { Event } from '@/Events/Event';

export class CommandExecuted extends Event {
  /**
   * Properties excluded from serialization: the connection object (with
   * its configuration) must never end up in a queue payload or broadcast.
   */
  protected static readonly serializable: string[] = ['redisConnection'];

  constructor(
    public readonly command: string,
    public readonly parameters: any[],
    public readonly time: number,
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
