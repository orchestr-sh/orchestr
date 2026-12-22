/**
 * Bus Facade
 *
 * Provides static access to the command bus (src/Bus/Dispatcher) for
 * dispatching commands and jobs, mapping command classes to handlers, piping
 * commands through bus middleware, and building chains/batches.
 *
 * The facade resolves the separately-bound `bus` container entry (not
 * `queue`); apps that never registered the BusServiceProvider get a dispatcher
 * created lazily over their `queue` service, and anything the bus does not
 * expose still falls through to the queue manager for backwards compatibility.
 *
 * @example
 * ```typescript
 * // Dispatch a command (self-handled synchronously) or a queueable job
 * await Bus.dispatch(new ProcessPodcast(podcastId));
 *
 * // Dispatch synchronously (never touches a real queue)
 * await Bus.dispatchSync(new ProcessPodcast(podcastId));
 *
 * // Map commands to handlers with container injection
 * Bus.map([[UpdatePodcast, UpdatePodcastHandler]]);
 *
 * // Command middleware (distinct from per-job worker middleware)
 * Bus.pipeThrough([AuditDispatch]);
 *
 * // Defer work past the response / past the transaction
 * Bus.dispatchAfterResponse(new SendNotification(id));
 * await Bus.dispatchAfterCommit(new AuditLog(entry));
 *
 * // Chain jobs
 * await Bus.chain([
 *   new ProcessPodcast(id),
 *   new OptimizePodcast(id),
 *   new ReleasePodcast(id),
 * ]).dispatch();
 *
 * // Batch jobs
 * const batch = await Bus.batch([
 *   new ProcessPodcast(1),
 *   new ProcessPodcast(2),
 * ])
 *   .then((batch) => console.log('Done'))
 *   .catch((batch, error) => console.error('Failed'))
 *   .dispatch();
 * ```
 */

import type { BusMiddlewarePipe } from '@/Bus/Contracts/BusMiddleware';
import type { CommandHandlerPairs } from '@/Bus/Mapper';
import type { HandlerTarget } from '@/Bus/Mapper';
import type { Application } from '@/Foundation/Application';
import type { PendingBatch } from '@/Queue/Batching/PendingBatch';
import type { Job } from '@/Queue/Job';
import type { PendingChain } from '@/Queue/PendingChain';
import type { QueueManager } from '@/Queue/QueueManager';
import { Dispatcher } from '@/Bus/Dispatcher';
import { Facade } from '@/Support/Facade';

class BusFacadeClass extends Facade {
  protected static getFacadeAccessor(): string {
    return 'bus';
  }

  /**
   * The command bus behind the facade. Lazily binds a dispatcher over the
   * `queue` service for applications that did not register the
   * BusServiceProvider, so historical `Bus.*` usage keeps working.
   */
  protected static dispatcher(): Dispatcher {
    const app = this.getFacadeApplication() as Application | undefined;

    if (!app) {
      throw new Error('Application not initialized. Cannot use the Bus facade.');
    }

    if (!app.bound('bus')) {
      app.instance('bus', new Dispatcher(app));
    }

    return app.make<Dispatcher>('bus');
  }

  /**
   * Dispatch a command to its appropriate handler: queueable jobs are pushed
   * through the queue, synchronous commands run in this process.
   */
  static dispatch(command: object): Promise<any> {
    return this.dispatcher().dispatch(command);
  }

  /**
   * Dispatch a command to its appropriate handler in the current process
   */
  static dispatchSync(command: object, handler?: HandlerTarget): Promise<any> {
    return this.dispatcher().dispatchSync(command, handler);
  }

  /**
   * Dispatch a command immediately without using the synchronous queue
   */
  static dispatchNow(command: object, handler?: HandlerTarget): Promise<any> {
    return this.dispatcher().dispatchNow(command, handler);
  }

  /**
   * Dispatch a command to its appropriate handler behind a queue
   */
  static dispatchToQueue(command: object): Promise<string> {
    return this.dispatcher().dispatchToQueue(command);
  }

  /**
   * Dispatch a command only after the current response has been sent
   */
  static dispatchAfterResponse(command: object, handler?: HandlerTarget): void {
    this.dispatcher().dispatchAfterResponse(command, handler);
  }

  /**
   * Dispatch a command only once the active database transaction commits;
   * a rollback discards the dispatch
   */
  static dispatchAfterCommit(command: object, handler?: HandlerTarget): Promise<any> {
    return this.dispatcher().dispatchAfterCommit(command, handler);
  }

  /**
   * Map commands to handlers: `Bus.map([[Command, Handler]])`
   */
  static map(map: CommandHandlerPairs): Dispatcher {
    return this.dispatcher().map(map);
  }

  /**
   * Set the command middleware every dispatch passes through
   */
  static pipeThrough(pipes: BusMiddlewarePipe[]): Dispatcher {
    return this.dispatcher().pipeThrough(pipes);
  }

  /**
   * Create a new chain of queueable jobs
   */
  static chain(jobs: Job[]): PendingChain {
    return this.dispatcher().chain(jobs);
  }

  /**
   * Create a new batch of queueable jobs
   */
  static batch(jobs: Job[]): PendingBatch {
    return this.dispatcher().batch(jobs);
  }
}

export const Bus = new Proxy(BusFacadeClass, {
  get(target, prop) {
    // First check if it's a static method on the facade class itself
    if (prop in target) {
      const value = (target as any)[prop];
      if (typeof value === 'function') {
        return value.bind(target);
      }
      return value;
    }

    // Then try to get from the command bus behind the facade
    try {
      const root = (target as any).dispatcher() as Dispatcher;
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

    // Finally fall through to the queue manager: the Bus facade historically
    // proxied QueueManager, and existing callers keep that surface.
    try {
      const app = (target as any).getFacadeApplication() as Application | undefined;
      const queue = app ? app.make<QueueManager>('queue') : undefined;
      if (queue && prop in queue) {
        const value = (queue as any)[prop];
        if (typeof value === 'function') {
          return (...args: any[]) => value.apply(queue, args);
        }
        return value;
      }
    } catch (error) {
      // Queue service not available yet
    }

    return undefined;
  },
}) as unknown as typeof BusFacadeClass & Dispatcher & QueueManager;
