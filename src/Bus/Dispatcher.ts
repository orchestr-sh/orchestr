/**
 * Dispatcher - Command Bus
 *
 * The first-class command bus: it routes a dispatched command to its
 * appropriate handler - in-process for synchronous commands, through the
 * queue for jobs explicitly marked queueable. Commands with a `handle`
 * method self-handle; `map()` associates command classes with handler
 * classes resolved through the container.
 *
 * Laravel: Illuminate\Bus\Dispatcher (13.48.x). Orchestr adaptations:
 * - `dispatch()`/`dispatchSync()`/`dispatchNow()` run bus middleware
 *   (`pipeThrough`) around the *routing decision*, so queued dispatches pass
 *   through the same pipes without bypassing their queue routing (Laravel
 *   defers queued-command middleware to the worker; our worker keeps its own
 *   per-job middleware contract, `JobMiddleware`, untouched).
 * - `dispatchAfterResponse()` parks the command in the true after-response
 *   seam introduced for deferred concurrency ('concurrency.deferred'),
 *   falling back to an immediate-microtask dispatch outside any scope.
 * - `dispatchAfterCommit()` uses the transaction system's existing
 *   after-commit callbacks, so a rollback discards the dispatch.
 *
 * @example
 * ```typescript
 * class SendReport {
 *   constructor(public reportId: number) {}
 *   async handle(): Promise<string> { return `report-${this.reportId}`; }
 * }
 *
 * const result = await Bus.dispatch(new SendReport(1));     // handled inline
 * await Bus.dispatch(new ExportReport(1));                  // queued (Job)
 * Bus.map([[SendReport, SendReportHandler]]);               // external handler
 * Bus.pipeThrough([AuditDispatch]);                         // command middleware
 * ```
 */

import type { DeferredCallbackRegistryContract } from '@/Concurrency/Contracts/DeferredCallbackRegistry';
import type { Application } from '@/Foundation/Application';
import type { QueueManager } from '@/Queue/QueueManager';
import { DeferredCallback } from '@/Concurrency/DeferredCallback';
import { Job } from '@/Queue/Job';
import { PendingChain } from '@/Queue/PendingChain';
import type { Batch } from './Batch';
import type { BatchRepository } from './BatchRepository';
import type { BusMiddlewarePipe } from './Contracts/BusMiddleware';
import type { DispatcherContract } from './Contracts/Dispatcher';
import type { QueueingDispatcherContract } from './Contracts/QueueingDispatcher';
import type { CommandHandlerPairs, HandlerTarget } from './Mapper';
import { BatchCallbackRegistry } from './BatchCallbackRegistry';
import { resolveBatchRepository } from './BatchRepositoryResolver';
import { isQueueable } from './Contracts/Queueable';
import { Mapper } from './Mapper';
import { PendingBatch } from './PendingBatch';
import { Pipeline } from './Pipeline';

/**
 * The queue surface the dispatcher pushes jobs through: the QueueManager
 * singleton (or the QueueFake) - both expose this subset.
 */
export interface BusQueueConnection {
  dispatch(job: Job): Promise<string>;
  dispatchSync(job: Job): Promise<void>;
  registerJob?(name: string, jobClass: new (...args: any[]) => Job): void;
  getJobClass?(name: string): (new (...args: any[]) => Job) | undefined;
}

/**
 * Minimal shape of a database connection with transaction callbacks
 * (duck-typed, same pattern as QueueManager/Events).
 */
interface TransactionConnectionLike {
  getTransactionLevel(): number;
  afterCommit(callback: () => any): void | Promise<void>;
}

/**
 * Minimal shape of a database manager used to resolve the transaction
 * connection governing after-commit dispatch.
 */
interface DatabaseManagerLike {
  connection(name?: string): {
    getTransactionLevel?(): number;
    afterCommit?(callback: () => any): void | Promise<void>;
  };
}

export class Dispatcher implements DispatcherContract, QueueingDispatcherContract {
  /**
   * The handler resolver (command class => handler mapping)
   * Laravel: Dispatcher's $handlers array / Mapper
   */
  readonly mapper: Mapper;

  /**
   * The pipes commands travel through before dispatch
   * Laravel: Dispatcher::$pipes
   */
  protected pipes: BusMiddlewarePipe[] = [];

  /**
   * Whether dispatchAfterResponse may defer work to the after-response seam
   */
  protected allowsDispatchingAfterResponses: boolean = true;

  /**
   * The queue resolver used to reach the QueueManager when a command is
   * routed to the queue. Resolved lazily per dispatch so faked or replaced
   * `queue` bindings are picked up without rebinding the bus.
   */
  protected queueResolver: () => BusQueueConnection;

  /**
   * The resolver producing the deferred-callback registry backing
   * dispatchAfterResponse, or null when the seam is unavailable.
   */
  protected deferredResolver: () => DeferredCallbackRegistryContract | null;

  constructor(
    protected container: Application,
    queueResolver?: () => BusQueueConnection,
    deferredResolver?: () => DeferredCallbackRegistryContract | null
  ) {
    this.mapper = new Mapper(container);
    this.queueResolver = queueResolver ?? (() => this.container.make<BusQueueConnection>('queue'));
    this.deferredResolver =
      deferredResolver ??
      (() =>
        this.container.bound('concurrency.deferred')
          ? this.container.make<DeferredCallbackRegistryContract>('concurrency.deferred')
          : null);
  }

  /**
   * Dispatch a command to its appropriate handler.
   *
   * Commands explicitly marked queueable (jobs, `queued = true`) are pushed
   * onto their queue through the QueueManager; synchronous commands run
   * through their handler immediately. Bus middleware wraps the routing
   * decision, so it runs for both paths.
   *
   * Laravel: Dispatcher::dispatch()
   */
  async dispatch(command: object): Promise<any> {
    return this.throughMiddleware(command, () =>
      this.commandShouldBeQueued(command) ? this.dispatchToQueue(command) : this.runNow(command)
    );
  }

  /**
   * Dispatch a command to its appropriate handler in the current process.
   *
   * Queueable jobs execute inline (Laravel sends them to the "sync" queue;
   * the QueueManager's `dispatchSync` is the orchestr equivalent), keeping the
   * historical `Bus.dispatchSync(job)` behaviour. Mapped handlers win so
   * command/handler separation survives synchronous execution.
   *
   * Laravel: Dispatcher::dispatchSync()
   */
  async dispatchSync(command: object, handler?: HandlerTarget): Promise<any> {
    return this.throughMiddleware(command, () => {
      if (command instanceof Job && !this.mapper.hasCommandHandler(command)) {
        return this.queue().dispatchSync(command);
      }

      return this.runNow(command, handler);
    });
  }

  /**
   * Dispatch a command in the current process without using the synchronous
   * queue - the handler (or the command's own `handle`) always runs inline.
   *
   * Laravel: Dispatcher::dispatchNow()
   */
  async dispatchNow(command: object, handler?: HandlerTarget): Promise<any> {
    return this.throughMiddleware(command, () => this.runNow(command, handler));
  }

  /**
   * Dispatch a command to its appropriate handler behind a queue.
   *
   * Only jobs (or `queued = true` commands carrying the job shape) can be
   * serialized onto a queue; everything else throws rather than running with
   * wrong semantics. Routing goes through `QueueManager.dispatch`, which
   * honours connection/queue/delay, unique locks, and `afterCommit`.
   *
   * Laravel: Dispatcher::dispatchToQueue() / pushCommandToQueue()
   *
   * @returns The queued job id
   */
  async dispatchToQueue(command: object): Promise<string> {
    if (!(command instanceof Job)) {
      throw new Error(
        `Cannot queue command [${this.displayName(command)}]: only classes extending Job can be pushed onto a queue. ` +
          'Use dispatch()/dispatchSync() to run it in this process.'
      );
    }

    const queue = this.queue();

    // Keep the worker able to deserialize the command, the way the event
    // dispatcher registers CallQueuedListener before pushing it.
    const name = command.constructor.name;
    if (typeof queue.registerJob === 'function' && queue.getJobClass?.(name) !== command.constructor) {
      queue.registerJob(name, command.constructor as new (...args: any[]) => Job);
    }

    return queue.dispatch(command);
  }

  /**
   * Dispatch a command only after the current response has been sent.
   *
   * Uses the true after-response seam (the deferred-callback registry the
   * HTTP/console kernels scope and flush) when the Concurrency component is
   * registered; callbacks are marked `always` because Laravel's
   * terminate-time dispatch runs regardless of the response status. Without a
   * registry (plain scripts, tests) the command still runs after the current
   * tick via setImmediate, mirroring the historic job behaviour.
   *
   * Laravel: Dispatcher::dispatchAfterResponse() via $app->terminating()
   */
  dispatchAfterResponse(command: object, handler?: HandlerTarget): void {
    const run = (): Promise<any> => this.dispatchSync(command, handler);

    if (!this.allowsDispatchingAfterResponses) {
      Promise.resolve()
        .then(run)
        .catch((error) => this.reportAfterResponseFailure(command, error));

      return;
    }

    const deferred = this.deferredResolver();

    if (deferred) {
      deferred.push(new DeferredCallback(async () => void (await run()), this.displayName(command), true));
      return;
    }

    setImmediate(() => {
      run().catch((error) => this.reportAfterResponseFailure(command, error));
    });
  }

  /**
   * Dispatch a command only once the active database transaction commits;
   * rolling the transaction back discards the dispatch.
   *
   * Jobs ride the queue connection's own after-commit deferral (pushed on
   * commit, dropped on rollback); plain commands park their synchronous
   * dispatch in the transaction callbacks. With no open transaction the
   * command dispatches immediately.
   *
   * @returns The job id for queued commands, the handler result for commands
   * executed without a transaction, or undefined when the dispatch was parked.
   */
  async dispatchAfterCommit(command: object, handler?: HandlerTarget): Promise<any> {
    if (isQueueable(command)) {
      (command as Job).afterCommit = true;
      return this.dispatch(command);
    }

    const connection = this.transactionConnection();

    if (!connection || connection.getTransactionLevel() === 0) {
      return this.dispatchSync(command, handler);
    }

    await connection.afterCommit(() => {
      void this.dispatchSync(command, handler);
    });

    return undefined;
  }

  /**
   * Register pipes (command middleware) every dispatch passes through.
   * Replaces the previously registered pipes, matching Laravel's setter-like
   * `pipeThrough`. Per-job worker middleware is unaffected.
   *
   * Laravel: Dispatcher::pipeThrough()
   */
  pipeThrough(pipes: BusMiddlewarePipe[]): this {
    this.pipes = [...pipes];
    return this;
  }

  /**
   * Map a set of commands to their handlers: `map([[Command, Handler]])`.
   *
   * Laravel: Dispatcher::map()
   */
  map(map: CommandHandlerPairs): this {
    this.mapper.map(map);
    return this;
  }

  /**
   * Determine if the given command has a mapped handler
   * Laravel: Dispatcher::hasCommandHandler()
   */
  hasCommandHandler(command: object): boolean {
    return this.mapper.hasCommandHandler(command);
  }

  /**
   * Retrieve the container-resolved handler for a command
   * Laravel: Dispatcher::getCommandHandler()
   */
  getCommandHandler(command: object): object | null {
    return this.mapper.getCommandHandler(command);
  }

  /**
   * Create a new pending chain of queueable jobs. The chain keeps dispatching
   * through the QueueManager, exactly as the historic Bus facade entry point.
   *
   * Laravel: Dispatcher::chain()
   */
  chain(jobs: Job[]): PendingChain {
    // The resolved 'queue' service is the QueueManager (or the QueueFake
    // duck-typing it in tests).
    return new PendingChain(this.queue() as unknown as QueueManager, jobs);
  }

  /**
   * Create a new batch of queueable jobs.
   * Laravel: Dispatcher::batch()
   */
  batch(jobs: Job[]): PendingBatch {
    return new PendingBatch(this.container, jobs);
  }

  /**
   * Look up a dispatched batch by id, reading persisted state. Works from any
   * application instance that resolves the same `queue.batching` storage.
   * Laravel: Bus::findBatch() via the BatchRepository binding.
   */
  async findBatch(batchId: string): Promise<Batch | null> {
    return this.batchRepository().find(batchId);
  }

  /**
   * The persistent batch repository behind batches on this application
   * Laravel: the container's BatchRepository binding
   */
  batchRepository(): BatchRepository {
    return resolveBatchRepository(this.container);
  }

  /**
   * Register a named batch callback so `PendingBatch.then('name')` (and the
   * other callback slots) can be resolved - in this and every process that
   * registers the same name. Closures passed straight to PendingBatch stay
   * process-local; nothing executable is ever stored with a batch.
   * Laravel: serialized closures, adapted to safe name-based registration.
   */
  registerBatchCallback(name: string, callback: (batch: Batch, error?: Error) => any): this {
    BatchCallbackRegistry.resolve(this.container).register(name, callback);
    return this;
  }

  /**
   * Enable dispatching after responses (default)
   * Laravel: Dispatcher::withDispatchingAfterResponses()
   */
  withDispatchingAfterResponses(): this {
    this.allowsDispatchingAfterResponses = true;
    return this;
  }

  /**
   * Disable dispatching after responses - commands dispatch immediately
   * Laravel: Dispatcher::withoutDispatchingAfterResponses()
   */
  withoutDispatchingAfterResponses(): this {
    this.allowsDispatchingAfterResponses = false;
    return this;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Route the dispatch through the bus middleware pipeline. A fresh Pipeline
   * instance carries one dispatch's state; concurrent dispatches never share
   * pipe positions.
   */
  protected throughMiddleware(command: object, destination: () => any): Promise<any> {
    return new Pipeline(this.container).send(command).through(this.pipes).then(destination);
  }

  /**
   * Whether a command should be sent to the queue instead of run inline.
   * Laravel: Dispatcher::commandShouldBeQueued() - only explicit opt-in
   * (ShouldQueue jobs / the `queued` marker) queues; plain commands never are.
   */
  protected commandShouldBeQueued(command: object): boolean {
    return isQueueable(command);
  }

  /**
   * Run a command in this process: the mapped handler if there is one, the
   * explicit handler argument next, then the command's own `handle`
   * (invoked through the container so its dependencies are injected) or
   * `__invoke`. This core does not apply pipes - every public entry point
   * wraps it in the pipeline exactly once.
   *
   * Laravel: Dispatcher::dispatchNow()'s handler resolution + destination
   */
  protected async runNow(command: object, handler?: HandlerTarget): Promise<any> {
    const instance = handler !== undefined ? this.resolveHandler(handler) : this.mapper.getCommandHandler(command);

    if (instance !== null && instance !== undefined) {
      return await this.callHandler(instance, command);
    }

    if (typeof (command as any).handle === 'function') {
      return await this.container.call([command, 'handle']);
    }

    if (typeof (command as any).__invoke === 'function') {
      return await this.container.call(command);
    }

    throw new Error(
      `No handler for command [${this.displayName(command)}]: it has no handle()/__invoke() method and no ` +
        'mapping was registered with Bus.map().'
    );
  }

  /**
   * Build a handler target passed straight to dispatchNow/dispatchSync
   */
  protected resolveHandler(handler: HandlerTarget): object {
    if (typeof handler === 'string' || typeof handler === 'function') {
      return this.container.make<object>(handler);
    }

    return handler;
  }

  /**
   * Invoke a resolved handler with the command (Laravel: handle() preferred,
   * __invoke() as fallback).
   */
  protected async callHandler(handler: object, command: object): Promise<any> {
    if (typeof (handler as any).handle === 'function') {
      return await (handler as any).handle(command);
    }

    if (typeof (handler as any).__invoke === 'function') {
      return await (handler as any).__invoke(command);
    }

    throw new Error(
      `Mapped handler [${this.displayName(handler)}] must expose a handle(command) or __invoke(command) method.`
    );
  }

  /**
   * Resolve the transaction-aware database connection for after-commit
   * dispatch, duck-typed through the container's default `db` binding.
   * Laravel: the queue layer's after-commit transaction deferral.
   */
  protected transactionConnection(): TransactionConnectionLike | null {
    if (!this.container.bound('db')) {
      return null;
    }

    try {
      const db = this.container.make<DatabaseManagerLike>('db');
      const connection = db.connection();

      if (typeof connection.getTransactionLevel !== 'function' || typeof connection.afterCommit !== 'function') {
        return null;
      }

      return connection as unknown as TransactionConnectionLike;
    } catch {
      // Database not bootable in this context: dispatch straight through
      return null;
    }
  }

  /**
   * The queue service (QueueManager or a faked equivalent)
   */
  protected queue(): BusQueueConnection {
    return this.queueResolver();
  }

  /**
   * After-response failures never bubble into an already-sent response; the
   * registry's reporter owns them when scoped, this covers the fallbacks.
   * Laravel: rescue(..., report: true)
   */
  protected reportAfterResponseFailure(command: object, error: unknown): void {
    console.error(`[Bus] Failed to dispatch command after response [${this.displayName(command)}]:`, error);
  }

  /**
   * Human-readable command name for errors and reports
   */
  protected displayName(command: object): string {
    return (command as any).displayName?.() ?? command.constructor?.name ?? Object.prototype.toString.call(command);
  }
}

/**
 * Build a dispatcher wired to an application container: the bus resolves the
 * `queue` service per dispatch (so Queue.fake() swaps are picked up) and uses
 * the `concurrency.deferred` registry for after-response dispatch.
 */
export function createDispatcher(container: Application): Dispatcher {
  return new Dispatcher(container);
}
