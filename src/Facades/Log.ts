/**
 * Log Facade - static access to the log channel manager
 * Laravel: Illuminate\Support\Facades\Log
 *
 * A runtime Proxy over the container's `log` binding (the {@link LogManager}),
 * so static-looking calls forward to the manager: `Log.channel('daily').info(...)`,
 * `Log.info(...)` (default channel), `Log.shareContext(...)`, `Log.listen(...)`.
 * The manager already proxies PSR levels to its default channel, so every level
 * helper and channel API is reachable straight off the facade.
 *
 * @example
 * Log.channel('daily').info('user {id}', { id: 1 })
 * Log.withContext({ tenant: 9 }).info('charged')
 * Log.stack(['daily', 'stderr']).error('boom')
 * Log.shareContext({ request_id: 'abc' })   // reaches later records on every channel
 * Log.listen((record) => debugbar.push(record))
 */

import type { LogManager } from '@/Log/LogManager';
import { Facade } from '@/Support/Facade';

class LogFacade extends Facade {
  protected static getFacadeAccessor(): string {
    return 'log';
  }
}

export const Log = new Proxy(LogFacade, {
  get(target, prop) {
    // Static members on the facade itself (setFacadeApplication, etc.).
    if (prop in target) {
      const value = (target as any)[prop];

      if (typeof value === 'function') {
        return value.bind(target);
      }

      return value;
    }

    // Otherwise forward to the LogManager (which forwards PSR levels to the
    // default channel and owns channel()/stack()/listen()/shareContext()).
    try {
      const root = (target as any).getFacadeRoot() as LogManager;

      if (root && prop in root) {
        const value = (root as any)[prop];

        if (typeof value === 'function') {
          return (...args: any[]) => value.apply(root, args);
        }

        return value;
      }
    } catch {
      // Facade root not available yet.
    }

    return undefined;
  },
}) as unknown as typeof LogFacade & LogManager;
