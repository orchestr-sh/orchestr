/**
 * Context Facade - Static access to the log context repository
 * Illuminate\Support\Facades\Context
 *
 * A runtime Proxy over the container's 'log.context' binding (the
 * Log/Context Repository installed by ContextServiceProvider), so
 * static-looking calls such as Context.add('request_id', id) forward to the
 * repository of the running application.
 *
 * Values added through the facade join the context bag of the current async
 * scope: the HTTP kernel and the queue worker each run their work inside a
 * scope, so request_id-style entries reach that request's log lines and job
 * payloads without leaking into concurrent requests.
 *
 * @example
 * Context.add('request_id', id)
 * Context.addHidden('api_key', key)   // never reaches all() or log records
 * Context.get('request_id')
 * Context.hasHidden('api_key')
 * Context.scope(() => ..., { step: 'checkout' })
 */

import type { ContextRepositoryContract } from '@/Log/Context/Contracts/ContextRepository';
import { Facade } from '@/Support/Facade';

class ContextFacade extends Facade {
  protected static getFacadeAccessor(): string {
    return 'log.context';
  }
}

export const Context = new Proxy(ContextFacade, {
  get(target, prop) {
    // First check if it's a static member on the facade class itself
    if (prop in target) {
      const value = (target as any)[prop];
      if (typeof value === 'function') {
        return value.bind(target);
      }
      return value;
    }

    // Then proxy to the context repository instance from the container
    try {
      const root = (target as any).getFacadeRoot() as ContextRepositoryContract;
      if (root && prop in root) {
        const value = (root as any)[prop];
        if (typeof value === 'function') {
          return (...args: any[]) => value.apply(root, args);
        }
        return value;
      }
    } catch {
      // Facade root not available yet
    }

    return undefined;
  },
}) as unknown as typeof ContextFacade & ContextRepositoryContract;
