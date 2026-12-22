/**
 * Redis Facade
 *
 * Static access to the shared Redis manager: named connections through
 * `Redis.connection('cache')`, manager operations like `extend()`,
 * `purge()`, and `disconnect()`, and - mirroring Laravel's facade magic -
 * plain Redis commands against the default connection via
 * `Redis.get('key')`.
 *
 * @example
 * ```typescript
 * import { Redis } from '@orchestr-sh/orchestr/Facades';
 *
 * await Redis.set('key', 'value');
 * const value = await Redis.get('key');
 *
 * await Redis.connection('cache').incrby('counter', 5);
 *
 * await Redis.pipeline(async (pipeline) => {
 *   pipeline.get('a');
 *   pipeline.get('b');
 * });
 * ```
 */

import type { RedisManager } from '@/Redis/RedisManager';
import { Facade } from '@/Support/Facade';

class RedisFacadeClass extends Facade {
  protected static getFacadeAccessor(): string {
    return 'redis';
  }
}

export const Redis = new Proxy(RedisFacadeClass, {
  get(target, prop) {
    // Statics on the facade class itself come first.
    if (typeof prop === 'string' && prop in target) {
      const value = (target as any)[prop];

      if (typeof value === 'function') {
        return value.bind(target);
      }

      return value;
    }

    if (typeof prop !== 'string') {
      return undefined;
    }

    try {
      const manager = (target as any).getFacadeRoot() as RedisManager;

      if (!manager) {
        return undefined;
      }

      // Manager methods win; everything else runs against the default
      // connection (Laravel: RedisManager::__call forwarding).
      const owner: any = prop in manager ? manager : manager.connection();
      const value = owner[prop];

      if (typeof value === 'function') {
        return (...args: any[]) => value.apply(owner, args);
      }

      return value;
    } catch {
      // Facade root (or its default connection) not available yet
    }

    return undefined;
  },
}) as unknown as typeof RedisFacadeClass & RedisManager & { [command: string]: any };
