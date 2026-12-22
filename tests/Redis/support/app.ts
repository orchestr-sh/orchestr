/**
 * Shared helpers for the Redis tests: a recording event dispatcher and a
 * small application factory that boots the RedisServiceProvider against a
 * configuration repository.
 */

import type { Event } from '@/Events/Event';
import { Application } from '@/Foundation/Application';
import { Config } from '@/Foundation/Config/Config';
import { RedisServiceProvider } from '@/Redis/RedisServiceProvider';

export class RecordingDispatcher {
  public events: Event[] = [];

  async dispatch(event: Event | string): Promise<unknown[]> {
    this.events.push(event as Event);

    return [];
  }
}

/**
 * A booted application with `config`/`events` services and the Redis
 * provider registered. The config items are installed before registration
 * so provider singletons see them.
 */
export function redisApp(items: Record<string, any> = {}): { app: Application; events: RecordingDispatcher } {
  const app = new Application('/tmp/orchestr-redis-tests');

  app.instance('config', new Config(items));

  const events = new RecordingDispatcher();
  app.instance('events', events);

  app.register(RedisServiceProvider);

  return { app, events };
}
