/**
 * BusServiceProvider
 *
 * Registers the command bus into the container, separately from the queue:
 *
 * - `bus` - the Dispatcher singleton the Bus facade resolves. It routes
 *   queueable commands through the `queue` service (resolved lazily per
 *   dispatch, so `Queue.fake()` swaps are observed) and defers
 *   after-response work to the `concurrency.deferred` registry when the
 *   Concurrency component is registered.
 *
 * The dispatcher is also aliased to its `Dispatcher` class so container
 * consumers can depend on the concrete type, mirroring Laravel's
 * `Dispatcher::class` => contract alias chain.
 *
 * Laravel: Illuminate\Bus\BusServiceProvider. Persistent batch repositories
 * (BatchRepository) arrive with ticket 057; the test double lives in
 * `Bus.fake()` (Support/Testing/Fakes/BusFake).
 *
 * @example
 * ```typescript
 * app.register(QueueServiceProvider);
 * app.register(BusServiceProvider);
 *
 * await Bus.dispatch(new ProcessPodcast(podcastId));
 * ```
 */

import { ServiceProvider } from '@/Foundation/ServiceProvider';
import { Dispatcher } from './Dispatcher';

export class BusServiceProvider extends ServiceProvider {
  /**
   * Register bus services
   */
  register(): void {
    this.app.singleton('bus', () => new Dispatcher(this.app));

    // Laravel: $app->alias(Dispatcher::class, DispatcherContract::class) -
    // in orchestr, string bindings play the contract role, so the class is
    // the alias pointing back at the 'bus' binding.
    this.app.alias('bus', Dispatcher);
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['bus'];
  }
}
