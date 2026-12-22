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
 * - `bus.batch.repository` - the persistent {@link BatchRepository} the bus
 *   and the queue workers share for batch state, built from the `queue.batching`
 *   connection/table (Laravel: the BatchRepository binding registered by
 *   Illuminate\Bus\BusServiceProvider).
 * - `bus.batch.callbacks` - the {@link BatchCallbackRegistry} holding named
 *   (multi-process) and process-local batch callbacks.
 *
 * The dispatcher is also aliased to its `Dispatcher` class so container
 * consumers can depend on the concrete type, mirroring Laravel's
 * `Dispatcher::class` => contract alias chain.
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
import { BATCH_CALLBACK_REGISTRY, BatchCallbackRegistry } from './BatchCallbackRegistry';
import { BATCH_REPOSITORY, makeBatchRepository } from './BatchRepositoryResolver';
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

    this.app.singleton(BATCH_REPOSITORY, () => makeBatchRepository(this.app));
    this.app.singleton(BATCH_CALLBACK_REGISTRY, () => new BatchCallbackRegistry());
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['bus', BATCH_REPOSITORY, BATCH_CALLBACK_REGISTRY];
  }
}
