import { resolveExceptionHandler } from '@/Foundation/Exceptions';
/**
 * ConcurrencyServiceProvider
 *
 * Wires the Concurrency component into the application:
 *
 * - `concurrency.deferred` - the request-scoped DeferredCallbackRegistry the
 *   HTTP and console kernels use to run deferred work after the response is
 *   sent (bound by name only; the kernels depend on it through a type-only
 *   contract, the same way they treat the log-context repository).
 * - `concurrency` - the ConcurrencyManager singleton the Concurrency facade
 *   resolves, sharing that registry.
 *
 * Boot connects deferred-failure reporting to the application's exception
 * handler, and installs a one-time process 'exit' hook so no task child or
 * worker outlives the application.
 *
 * Laravel: Illuminate\Concurrency\ConcurrencyServiceProvider.
 *
 * @example
 * ```typescript
 * app.register(ConcurrencyServiceProvider);
 *
 * await Concurrency.run([slowA, slowB]);
 * ```
 */
import { ServiceProvider } from '@/Foundation/ServiceProvider';
import type { DeferredCallback } from './DeferredCallback';
import { ConcurrencyManager } from './ConcurrencyManager';
import { DeferredCallbackRegistry } from './DeferredCallbackRegistry';

/**
 * Managers of registered applications, for the single shared 'exit' hook.
 */
const liveManagers = new Set<ConcurrencyManager>();

let exitHookInstalled = false;

export class ConcurrencyServiceProvider extends ServiceProvider {
  register(): void {
    this.app.singleton('concurrency.deferred', () => new DeferredCallbackRegistry());

    this.app.singleton(
      'concurrency',
      () => new ConcurrencyManager(this.app, this.app.make<DeferredCallbackRegistry>('concurrency.deferred'))
    );
  }

  boot(): void {
    const manager = this.app.make<ConcurrencyManager>('concurrency');
    const registry = this.app.make<DeferredCallbackRegistry>('concurrency.deferred');

    // Deferred work runs after the response was sent: there is nothing left
    // to render, so failures go to the exception handler (which reports to
    // the log infrastructure) instead of throwing into a finished request.
    // Laravel: rescue($callback, report: true) in DeferredCallbackCollection.
    registry.setReporter((error: unknown, callback: DeferredCallback) => {
      try {
        resolveExceptionHandler(this.app).report(error);
      } catch {
        console.error(`Deferred task [${callback.name}] failed:`, error);
      }
    });

    liveManagers.add(manager);

    if (!exitHookInstalled) {
      exitHookInstalled = true;

      // Workers die with the process; child processes do not. 'exit' cannot
      // await, so this is the synchronous SIGKILL sweep.
      process.on('exit', () => {
        for (const live of liveManagers) {
          live.disposeSync();
        }
      });
    }
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['concurrency', 'concurrency.deferred'];
  }
}

/**
 * Drop an application's manager from the shutdown sweep (test flushes).
 */
export function forgetConcurrencyManager(manager: ConcurrencyManager): void {
  liveManagers.delete(manager);
}
