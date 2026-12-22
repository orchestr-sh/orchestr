/**
 * Concurrency Facade
 *
 * Static access to the concurrency manager: `Concurrency.run([...], 30)`,
 * `Concurrency.defer({...})`, and driver selection with
 * `Concurrency.driver('worker').run(...)`.
 *
 * The facade resolves the `concurrency` container binding when an application
 * registered one (via ConcurrencyServiceProvider); with no binding it falls
 * back to the process-wide default manager, so standalone scripts and tests
 * can run tasks without booting anything. Deferred callbacks always park in
 * whichever registry the facade is talking to - the application's when bound,
 * so the HTTP/console kernels (which read the same binding) flush it.
 *
 * @example
 * ```typescript
 * import { Concurrency } from '@orchestr-sh/orchestr/Facades';
 *
 * const [users, orders] = await Concurrency.run([
 *   () => fetchUserCount(),
 *   () => fetchOrderCount(),
 * ], 30);
 *
 * const results = await Concurrency.run({
 *   users: () => fetchUserCount(),
 *   orders: () => fetchOrderCount(),
 * });
 *
 * Concurrency.defer(() => sendReceipt(order)); // runs after the response
 * ```
 */

import type { ConcurrencyManager } from '@/Concurrency/ConcurrencyManager';
import { defaultConcurrencyManager } from '@/Concurrency/ConcurrencyManager';
import { Facade } from '@/Support/Facade';

class ConcurrencyFacadeClass extends Facade {
  protected static getFacadeAccessor(): string {
    return 'concurrency';
  }
}

/**
 * The active manager: the container's `concurrency` binding when present,
 * the process-wide default otherwise.
 */
function resolveManager(): ConcurrencyManager {
  try {
    const app = Facade.getFacadeApplication();

    if (app && app.bound('concurrency')) {
      return app.make<ConcurrencyManager>('concurrency');
    }
  } catch {
    // Fall through to the default manager.
  }

  return defaultConcurrencyManager();
}

export const Concurrency = new Proxy(ConcurrencyFacadeClass, {
  get(target, prop) {
    // Statics on the facade class itself come first.
    if (prop in target) {
      const value = (target as any)[prop];

      if (typeof value === 'function') {
        return value.bind(target);
      }

      return value;
    }

    // Everything else runs against the manager.
    const root = resolveManager();

    const value = (root as any)[prop];

    if (typeof value === 'function') {
      return (...args: any[]) => value.apply(root, args);
    }

    return value;
  },
}) as unknown as typeof ConcurrencyFacadeClass & ConcurrencyManager;
