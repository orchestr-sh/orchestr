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

import type { Batch } from '@/Bus/Batch';
import type { BusMiddlewarePipe } from '@/Bus/Contracts/BusMiddleware';
import type { CommandHandlerPairs } from '@/Bus/Mapper';
import type { HandlerTarget } from '@/Bus/Mapper';
import type { PendingBatch } from '@/Bus/PendingBatch';
import type { Application } from '@/Foundation/Application';
import type { Job } from '@/Queue/Job';
import type { PendingChain } from '@/Queue/PendingChain';
import type { QueueManager } from '@/Queue/QueueManager';
import type { FakeMatcher } from '@/Support/Testing/Fakes/matchers';
import type { PendingBatchFake } from '@/Support/Testing/Fakes/PendingBatchFake';
import { Dispatcher } from '@/Bus/Dispatcher';
import { Facade } from '@/Support/Facade';
import { BusFake } from '@/Support/Testing/Fakes/BusFake';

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
   * Fake the command bus for testing
   *
   * Replaces the `bus` binding with a BusFake that records dispatches on every
   * channel (queued, sync, after-response, after-commit) instead of running
   * handlers or pushing jobs, and answers Laravel-style assertions. Only the
   * bus is swapped: the `queue` service and any active `Queue.fake()` are left
   * untouched.
   *
   * @param commands - Optional list of commands (class, name or predicate) to
   *                   intercept; everything else still dispatches for real.
   *                   When omitted, everything is faked.
   * @returns BusFake instance for making assertions
   *
   * @example
   * ```typescript
   * const bus = Bus.fake();
   *
   * await Bus.dispatch(new ProcessPodcast(1));
   *
   * bus.assertDispatched(ProcessPodcast);
   * bus.assertDispatchedToQueue(ProcessPodcast);
   * ```
   */
  static fake(commands?: FakeMatcher[]): BusFake {
    const app = this.getFacadeApplication();
    const fake = new BusFake(this.realDispatcher(), app);

    if (commands && commands.length > 0) {
      fake.setFakedCommands(commands);
    }

    app.instance('bus', fake as unknown as Dispatcher);

    // Drop any cached facade root so subsequent Bus.* calls resolve the fake.
    this.clearResolvedInstance(this.getFacadeAccessor());

    return fake;
  }

  /**
   * Fake the command bus except for the given commands, which keep dispatching
   * through the real dispatcher.
   * Laravel: Bus::fake()->except($jobs)
   */
  static fakeExcept(commands: FakeMatcher[]): BusFake {
    const app = this.getFacadeApplication();
    const fake = new BusFake(this.realDispatcher(), app);

    fake.setExceptedCommands(commands);

    app.instance('bus', fake as unknown as Dispatcher);
    this.clearResolvedInstance(this.getFacadeAccessor());

    return fake;
  }

  /**
   * Fake commands only for the duration of a callback, then restore the real
   * dispatcher (same lifecycle as Event.fakeFor).
   */
  static async fakeFor<T>(callback: (fake: BusFake) => T | Promise<T>): Promise<[T, BusFake]> {
    const fake = this.fake();

    try {
      const result = await callback(fake);

      return [result, fake];
    } finally {
      this.restoreFake();
    }
  }

  /**
   * The real dispatcher the fake wraps: the bound `bus` service, unwrapped
   * when a previous fake is still installed, so repeated `Bus.fake()` calls
   * never stack fakes around each other.
   */
  private static realDispatcher(): Dispatcher {
    const app = this.getFacadeApplication() as Application | undefined;
    const current = app && app.bound('bus') ? app.make<object>('bus') : undefined;

    if (current instanceof BusFake) {
      return current.dispatcher as unknown as Dispatcher;
    }

    return this.dispatcher();
  }

  /**
   * Stop faking commands and restore the real dispatcher on the `bus` binding.
   */
  static restoreFake(): void {
    const app = this.getFacadeApplication();
    const current = app.bound('bus') ? app.make<object>('bus') : undefined;

    if (current instanceof BusFake) {
      current.restore();
    } else {
      this.clearResolvedInstance(this.getFacadeAccessor());
    }
  }

  /**
   * Check if the command bus is currently faked
   */
  static isFaked(): boolean {
    try {
      const app = this.getFacadeApplication();

      return app.bound('bus') && app.make<object>('bus') instanceof BusFake;
    } catch (error) {
      return false;
    }
  }

  /**
   * The fake instance behind the facade
   *
   * @throws Error if Bus.fake() hasn't been called
   */
  protected static getFakeInstance(): BusFake {
    const app = this.getFacadeApplication();
    const instance = app.bound('bus') ? app.make<BusFake>('bus') : undefined;

    if (!(instance instanceof BusFake)) {
      throw new Error('Bus facade is not faked. Call Bus.fake() before making assertions.');
    }

    return instance;
  }

  // ==================== Assertion delegates ====================
  // Thin forwards onto the installed BusFake, mirroring the Event facade.

  /**
   * Assert a command was dispatched on any channel (Bus.fake() required)
   */
  static assertDispatched(command: FakeMatcher, callback?: (command: any) => boolean): void {
    this.getFakeInstance().assertDispatched(command, callback);
  }

  /**
   * Assert a command was dispatched a specific number of times, across channels
   */
  static assertDispatchedTimes(command: FakeMatcher, times: number = 1): void {
    this.getFakeInstance().assertDispatchedTimes(command, times);
  }

  /**
   * Assert a command was explicitly dispatched synchronously
   */
  static assertDispatchedSync(command: FakeMatcher, callback?: (command: any) => boolean): void {
    this.getFakeInstance().assertDispatchedSync(command, callback);
  }

  /**
   * Assert a command was queued (dispatch() of a queueable, dispatchToQueue(),
   * or a chain head)
   */
  static assertDispatchedToQueue(command: FakeMatcher, callback?: (command: any) => boolean): void {
    this.getFakeInstance().assertDispatchedToQueue(command, callback);
  }

  /**
   * Assert a command was dispatched after the response was sent
   */
  static assertDispatchedAfterResponse(command: FakeMatcher, callback?: (command: any) => boolean): void {
    this.getFakeInstance().assertDispatchedAfterResponse(command, callback);
  }

  /**
   * Assert a command was parked for after-commit dispatch
   */
  static assertDispatchedAfterCommit(command: FakeMatcher, callback?: (command: any) => boolean): void {
    this.getFakeInstance().assertDispatchedAfterCommit(command, callback);
  }

  /**
   * Assert a command was NOT dispatched on any channel
   */
  static assertNotDispatched(command: FakeMatcher, callback?: (command: any) => boolean): void {
    this.getFakeInstance().assertNotDispatched(command, callback);
  }

  /**
   * Assert no commands were dispatched at all
   */
  static assertNothingDispatched(): void {
    this.getFakeInstance().assertNothingDispatched();
  }

  /**
   * Assert a chain of commands was dispatched, in order
   */
  static assertChained(expectedChain: FakeMatcher[]): void {
    this.getFakeInstance().assertChained(expectedChain);
  }

  /**
   * Assert a batch of jobs was dispatched
   */
  static assertBatched(matcher: FakeMatcher[] | ((batch: PendingBatchFake) => boolean)): void {
    this.getFakeInstance().assertBatched(matcher);
  }

  /**
   * Assert a job was included in a dispatched batch (Laravel 13)
   */
  static assertBatchedJob(job: FakeMatcher, callback?: ((command: any) => boolean) | number): void {
    this.getFakeInstance().assertBatchedJob(job, callback);
  }

  /**
   * Assert the number of batches that have been dispatched
   */
  static assertBatchCount(count: number): void {
    this.getFakeInstance().assertBatchCount(count);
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

  /**
   * Retrieve a dispatched batch by id from persistent storage: works across
   * processes (the queue config's `batching` table backs it).
   * Laravel: Bus::findBatch()
   */
  static findBatch(batchId: string): Promise<Batch | null> {
    return this.dispatcher().findBatch(batchId);
  }

  /**
   * Register a named batch callback (`Bus.batch(...).then('name')`) so any
   * process that registers the same name can fire it. Closures passed to the
   * pending batch remain process-local; nothing executable is stored.
   */
  static registerBatchCallback(name: string, callback: (batch: Batch, error?: Error) => any): Dispatcher {
    return this.dispatcher().registerBatchCallback(name, callback);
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
