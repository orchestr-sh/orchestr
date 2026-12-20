/**
 * Cookie Facade
 *
 * Static access to the application's cookie jar: build a cookie, queue one
 * for the next response, take it back out of the queue.
 *
 * @example
 * ```typescript
 * import { Cookie } from '@orchestr-sh/orchestr/Facades';
 *
 * Cookie.queue('theme', 'dark', 60 * 24);   // sent with the next response
 * Cookie.hasQueued('theme');                // true
 * Cookie.unqueue('theme');
 *
 * const cookie = Cookie.forever('invite', 'abc123');
 * cookie.maxAge; // 34560000 - 400 days
 * ```
 */

import type { CookieQueueingFactory } from '@/Cookie/Contracts/QueueingFactory';
import { Facade } from '@/Support/Facade';

class CookieFacadeClass extends Facade {
  protected static getFacadeAccessor(): string {
    return 'cookie';
  }
}

export const Cookie = new Proxy(CookieFacadeClass, {
  get(target, prop) {
    // First check if it's a static method on the facade class itself
    if (prop in target) {
      const value = (target as any)[prop];
      if (typeof value === 'function') {
        return value.bind(target);
      }
      return value;
    }

    // Then proxy to the cookie jar instance
    try {
      const root = (target as any).getFacadeRoot() as CookieQueueingFactory;
      if (root && prop in root) {
        const value = (root as any)[prop];
        if (typeof value === 'function') {
          return (...args: any[]) => value.apply(root, args);
        }
        return value;
      }
    } catch (error) {
      // Facade root not available yet
    }

    return undefined;
  },
}) as unknown as typeof CookieFacadeClass & CookieQueueingFactory;
