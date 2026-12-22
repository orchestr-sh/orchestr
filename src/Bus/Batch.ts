/**
 * Batch
 *
 * Represents a persistent batch of queued jobs. The counts, failed job ids
 * and options live in the `queue.batching` repository, so any process - the
 * dispatcher, a worker, a console command - can inspect and advance the same
 * batch. This class mirrors Laravel's Illuminate\Bus\Batch (13.48): atomic
 * repository updates drive the completion/failure/finally transitions, and
 * each transition is observable by exactly one recorder.
 *
 * Orchestr adaptations vs. Laravel:
 * - Callbacks are *names* registered in the {@link BatchCallbackRegistry}
 *   (persisted, safe across processes) or process-local closures remembered
 *   by the same registry. No JavaScript function is ever serialized into the
 *   batch row; see the registry docs for the multi-process contract.
 * - Repository count updates carry a `changed` flag: a suppressed update
 *   (already-zero pending count, fully-run batch) never re-fires callbacks,
 *   making recording idempotent even under duplicate success/failure paths.
 */

import type { Application } from '@/Foundation/Application';
import type { Job } from '@/Queue/Job';
import type { BatchCallbackRegistry, BatchCallbackKind } from './BatchCallbackRegistry';
import type { BatchRepository } from './BatchRepository';
import type { BatchReference } from './Contracts/Batchable';
import { BATCH_CALLBACK_REGISTRY, BatchCallbackRegistry as Registry } from './BatchCallbackRegistry';
import { BatchCanceled } from './Events/BatchCanceled';
import { BatchFinished } from './Events/BatchFinished';
import { UpdatedBatchJobCounts } from './UpdatedBatchJobCounts';

/**
 * A batch callback: a string names a registered handler (serializable, fires
 * in every process that registered it); a function is process-local.
 */
export type BatchCallback = string | ((batch: Batch, error?: Error) => unknown);

/**
 * The persisted (and in-flight) options of a batch. Laravel stores PHP
 * closures here via serializable closures; orchestr stores callback *names*
 * plus plain JSON option values (allowFailures, connection, queue, ...).
 */
export interface BatchOptions {
  before?: BatchCallback[];
  progress?: BatchCallback[];
  then?: BatchCallback[];
  catch?: BatchCallback[];
  failure?: BatchCallback[];
  finally?: BatchCallback[];
  allowFailures?: boolean;
  connection?: string;
  queue?: string;
  [option: string]: any;
}

/**
 * The legacy in-memory options shape accepted by the original
 * `Queue/Batching` Batch. Kept as a type so old imports still type-check.
 */
export interface LegacyBatchOptions {
  thenCallbacks: Array<(batch: Batch) => void | Promise<void>>;
  catchCallbacks: Array<(batch: Batch, error: Error) => void | Promise<void>>;
  finallyCallbacks: Array<(batch: Batch) => void | Promise<void>>;
  allowFailures: boolean;
}

/** The stored columns of a batch record, as a repository round-trips them */
export interface BatchAttributes {
  id: string;
  name: string;
  totalJobs: number;
  pendingJobs: number;
  failedJobs?: number;
  failedJobIds?: string[];
  options?: BatchOptions;
  createdAt?: Date;
  cancelledAt?: Date | null;
  finishedAt?: Date | null;
}

/**
 * The queue service Batch.add() pushes jobs through (the QueueManager, or a
 * QueueFake duck-typing it). Registration keeps the worker able to
 * deserialize the batched commands, mirroring Dispatcher::dispatchToQueue.
 */
export interface BatchQueueConnection {
  dispatch(job: Job): Promise<string>;
  registerJob?(name: string, jobClass: new (...args: any[]) => Job): void;
  getJobClass?(name: string): (new (...args: any[]) => Job) | undefined;
}

export class Batch implements BatchReference {
  public readonly id: string;
  public readonly name: string;

  protected _totalJobs: number;
  protected _pendingJobs: number;
  protected _failedJobs: number;
  protected _failedJobIds: string[];
  protected _options: BatchOptions;
  protected _createdAt: Date;
  protected _cancelledAt: Date | null;
  protected _finishedAt: Date | null;

  constructor(
    protected app: Application | null,
    protected repository: BatchRepository,
    attributes: BatchAttributes
  ) {
    this.id = attributes.id;
    this.name = attributes.name;
    this._totalJobs = attributes.totalJobs;
    this._pendingJobs = attributes.pendingJobs;
    this._failedJobs = attributes.failedJobs ?? 0;
    this._failedJobIds = attributes.failedJobIds ?? [];
    this._options = attributes.options ?? {};
    this._createdAt = attributes.createdAt ?? new Date();
    this._cancelledAt = attributes.cancelledAt ?? null;
    this._finishedAt = attributes.finishedAt ?? null;
  }

  /**
   * The repository backing this batch (batch-aware workers and commands use
   * it for pruning/cancel of other batches without re-resolving the binding)
   */
  get storage(): BatchRepository {
    return this.repository;
  }

  /**
   * Total number of jobs the batch was asked to run
   */
  get totalJobs(): number {
    return this._totalJobs;
  }

  /**
   * Jobs that have not completed successfully yet. Failed jobs stay counted
   * as pending until they succeed on a retry (Laravel's accounting).
   */
  get pendingJobs(): number {
    return this._pendingJobs;
  }

  /**
   * Number of jobs recorded as failed
   */
  get failedJobs(): number {
    return this._failedJobs;
  }

  /**
   * Identifiers (job uuids) recorded as failed
   */
  get failedJobIds(): string[] {
    return [...this._failedJobIds];
  }

  /**
   * The batch options: persisted callback names, allowFailures, connection,
   * queue and any custom `withOption` payload.
   */
  get options(): BatchOptions {
    return this._options;
  }

  get createdAt(): Date {
    return this._createdAt;
  }

  get cancelledAt(): Date | null {
    return this._cancelledAt;
  }

  get finishedAt(): Date | null {
    return this._finishedAt;
  }

  /**
   * Get a fresh instance of this batch, re-read from storage. Laravel fires
   * callbacks with this fresh view so they observe the just-applied counts.
   */
  async fresh(): Promise<Batch | null> {
    return this.repository.find(this.id);
  }

  /**
   * Add additional jobs to the batch: the counts move atomically inside a
   * repository transaction and each job is stamped and dispatched through
   * the queue. Adding to a finished or cancelled batch is rejected - the
   * counters of a closed batch must stay authoritative.
   *
   * @returns A fresh copy of the batch including the added jobs
   */
  async add(jobs: Job | Job[]): Promise<Batch> {
    const list = (Array.isArray(jobs) ? jobs : [jobs]).flat();

    if (list.length === 0) {
      return (await this.fresh()) ?? this;
    }

    // Re-check against stored state so another process's cancel/finish
    // cannot be raced with a stale in-memory snapshot.
    const live = await this.fresh();

    if (!live) {
      throw new Error(`Cannot add jobs to a deleted batch [${this.id}].`);
    }

    this._totalJobs = live.totalJobs;
    this._pendingJobs = live.pendingJobs;
    this._failedJobs = live.failedJobs;
    this._cancelledAt = live.cancelledAt;
    this._finishedAt = live.finishedAt;

    // A cancelled batch is also finished; check cancellation first so the
    // rejection names the actual reason.
    if (this.cancelled()) {
      throw new Error(`Cannot add jobs to a cancelled batch [${this.id}].`);
    }

    if (this.finished()) {
      throw new Error(`Cannot add jobs to a finished batch [${this.id}].`);
    }

    const queue = this.queueConnection();

    // The increment and the pushes succeed or roll back together (Laravel
    // runs Batch::add inside the repository transaction for exactly this
    // reason); a rejected push leaves the stored counts untouched.
    await this.repository.transaction(async () => {
      await this.repository.incrementTotalJobs(this.id, list.length);

      for (const job of list) {
        this.stamp(job);

        if (this._options.connection) {
          job.connection = this._options.connection;
        }

        if (this._options.queue) {
          job.queue = this._options.queue;
        }

        // Keep the worker able to deserialize the job, the same way the
        // command bus registers commands before pushing them.
        const name = job.constructor.name;
        if (typeof queue.registerJob === 'function' && queue.getJobClass?.(name) !== job.constructor) {
          queue.registerJob(name, job.constructor as new (...args: any[]) => Job);
        }

        await queue.dispatch(job);
      }
    });

    return (await this.fresh()) ?? this;
  }

  /**
   * Get the number of jobs that have been processed by the batch thus far
   * Laravel: Batch::processedJobs()
   */
  get processedJobs(): number {
    return this._totalJobs - this._pendingJobs;
  }

  /**
   * Percentage of jobs processed (0-100). Laravel reports 0 for an empty
   * batch; the original orchestr surface reported 100 - keep it: callers
   * render `progress()` directly.
   */
  progress(): number {
    if (this._totalJobs === 0) return 100;
    return Math.round((this.processedJobs / this._totalJobs) * 100);
  }

  /**
   * Whether the batch has finished executing
   */
  finished(): boolean {
    return this._finishedAt !== null;
  }

  /**
   * Whether the batch has been cancelled
   */
  cancelled(): boolean {
    return this._cancelledAt !== null;
  }

  /**
   * Alias of `cancelled()` (Laravel exposes both spellings)
   */
  canceled(): boolean {
    return this.cancelled();
  }

  /**
   * Whether the batch tolerates job failures without being cancelled
   */
  allowsFailures(): boolean {
    return this._options.allowFailures === true;
  }

  /**
   * Whether any job of this batch has failed
   */
  hasFailures(): boolean {
    return this._failedJobs > 0;
  }

  /**
   * Record that a job within the batch finished successfully, executing any
   * callbacks if necessary. The repository's guarded decrement hands back
   * the post-update counts, so exactly one recorder sees the batch reach
   * zero pending jobs; duplicate records report `changed: false` and fire
   * nothing.
   */
  async recordSuccessfulJob(jobId: string): Promise<void> {
    const counts = await this.repository.decrementPendingJobs(this.id, jobId);

    this.syncCounts(counts);

    if (!counts.changed) {
      return;
    }

    if (this.hasProgressCallbacks()) {
      await this.invokeCallbacks('progress');
    }

    if (counts.pendingJobs === 0) {
      await this.repository.markAsFinished(this.id);
      this._finishedAt = new Date();
      await this.fireEvent(new BatchFinished(this));

      if (this.hasThenCallbacks()) {
        await this.invokeCallbacks('then');
      }
    }

    if (counts.allJobsHaveRanExactlyOnce() && this.hasFinallyCallbacks()) {
      await this.invokeCallbacks('finally');
    }
  }

  /**
   * Record that a job within the batch failed permanently (final attempt),
   * executing any callbacks if necessary. Follows Laravel: the first failure
   * of a non-allowFailures batch cancels it, `catch` fires once per batch on
   * that first failure, `failure`/`progress` fire per failure when failures
   * are allowed, and `finally` runs when every job has run exactly once.
   *
   * A failed job is NOT removed from the pending count - `pendingJobs -
   * failedJobs` reaching zero is what signals "all jobs have run".
   */
  async recordFailedJob(jobId: string, error: Error): Promise<void> {
    const counts = await this.repository.incrementFailedJobs(this.id, jobId);

    this.syncCounts(counts);

    if (!counts.changed) {
      return;
    }

    if (counts.failedJobs === 1 && !this.allowsFailures()) {
      await this.cancel();
    }

    if (this.allowsFailures()) {
      if (this.hasProgressCallbacks()) {
        await this.invokeCallbacks('progress', error);
      }

      if (this.hasFailureCallbacks()) {
        await this.invokeCallbacks('failure', error);
      }
    }

    if (counts.failedJobs === 1 && this.hasCatchCallbacks()) {
      await this.invokeCallbacks('catch', error);
    }

    if (counts.allJobsHaveRanExactlyOnce() && this.hasFinallyCallbacks()) {
      await this.invokeCallbacks('finally');
    }
  }

  /**
   * Cancel the batch: the record gets `cancelled_at` (and `finished_at`, so
   * a later success trickle cannot re-open it). Batched jobs are not
   * deleted from the queues - job code should check
   * `this.batch()?.cancelled()` and return early, as documented by Laravel.
   */
  async cancel(): Promise<void> {
    await this.repository.cancel(this.id);

    this._cancelledAt = new Date();
    this._finishedAt = this._finishedAt ?? new Date();

    await this.fireEvent(new BatchCanceled(this));
  }

  /**
   * Delete the batch record from storage
   */
  async delete(): Promise<void> {
    await this.repository.delete(this.id);
    this.forgetLocalCallbacks();
  }

  /**
   * Whether the batch has "then" (all-jobs-succeeded) callbacks
   */
  hasThenCallbacks(): boolean {
    return this.callbacksFor('then').length > 0;
  }

  /**
   * Whether the batch has "catch" (first failure) callbacks
   */
  hasCatchCallbacks(): boolean {
    return this.callbacksFor('catch').length > 0;
  }

  /**
   * Whether the batch has "failure" (per-failure, allowFailures only)
   * callbacks
   */
  hasFailureCallbacks(): boolean {
    return this.callbacksFor('failure').length > 0;
  }

  /**
   * Whether the batch has "finally" callbacks
   */
  hasFinallyCallbacks(): boolean {
    return this.callbacksFor('finally').length > 0;
  }

  /**
   * Whether the batch has "progress" callbacks
   */
  hasProgressCallbacks(): boolean {
    return this.callbacksFor('progress').length > 0;
  }

  /**
   * A plain-object snapshot for inspection/logging
   */
  toJSON(): Record<string, any> {
    return {
      id: this.id,
      name: this.name,
      totalJobs: this._totalJobs,
      pendingJobs: this._pendingJobs,
      failedJobs: this._failedJobs,
      failedJobIds: this.failedJobIds,
      processedJobs: this.processedJobs,
      progress: this.progress(),
      cancelled: this.cancelled(),
      finished: this.finished(),
      options: this._options,
      createdAt: this._createdAt.toISOString(),
      cancelledAt: this._cancelledAt?.toISOString() ?? null,
      finishedAt: this._finishedAt?.toISOString() ?? null,
    };
  }

  /**
   * Alias of `toJSON()` matching Laravel's Arrayable surface
   */
  toArray(): Record<string, any> {
    return this.toJSON();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Reflect freshly returned repository counts onto this snapshot so callers
   * can inspect the batch without another round trip.
   */
  protected syncCounts(counts: UpdatedBatchJobCounts): void {
    this._pendingJobs = counts.pendingJobs;
    this._failedJobs = counts.failedJobs;
  }

  /**
   * The queue service batched jobs are pushed through
   */
  protected queueConnection(): BatchQueueConnection {
    if (!this.app) {
      throw new Error('Cannot add jobs to a batch without an application to resolve the queue service.');
    }

    return this.app.make<BatchQueueConnection>('queue');
  }

  /**
   * Stamp a job with this batch's id. `_batchId` is the historic orchestr
   * stamp (QueueFake reads it); the public `batchId` follows Laravel's
   * Batchable trait and survives serialization into the job payload data.
   */
  protected stamp(job: Job): void {
    (job as any)._batchId = this.id;
    (job as any).batchId = this.id;
  }

  /**
   * The application's callback registry, when driven by one
   */
  protected registry(): BatchCallbackRegistry | null {
    if (!this.app || !this.app.bound(BATCH_CALLBACK_REGISTRY)) {
      return null;
    }

    return this.app.make<Registry>(BATCH_CALLBACK_REGISTRY);
  }

  /**
   * Collect the handlers registered for a callback kind: named callbacks
   * from the batch options (resolved in this process) plus the closures this
   * process remembered locally for the batch.
   */
  protected callbacksFor(kind: BatchCallbackKind): Array<(batch: Batch, error?: Error) => any> {
    const registry = this.registry();
    const entries: BatchCallback[] = (this._options[kind] as BatchCallback[] | undefined) ?? [];
    const handlers: Array<(batch: Batch, error?: Error) => any> = [];

    for (const entry of entries) {
      if (typeof entry === 'string') {
        const resolved = registry?.resolve(entry);

        if (resolved) {
          handlers.push(resolved);
        }

        continue;
      }

      // Functions never reach stored rows; the in-flight options object a
      // freshly built Batch may still carry (direct construction) is usable.
      handlers.push(entry);
    }

    if (registry) {
      handlers.push(...registry.locals(this.id, kind));
    }

    return handlers;
  }

  /**
   * Invoke the callbacks of a kind with a fresh view of the batch.
   * Laravel: Batch::invokeCallbacks()
   */
  protected async invokeCallbacks(kind: BatchCallbackKind, error?: Error): Promise<void> {
    const handlers = this.callbacksFor(kind);

    if (handlers.length === 0) {
      return;
    }

    // Laravel hands the callbacks the fresh batch so the counts reflect the
    // transition that triggered them.
    const batch = (await this.fresh()) ?? this;

    for (const handler of handlers) {
      try {
        await handler(batch, error);
      } catch (callbackError) {
        console.error(`[Bus] Error in batch ${kind} callback for batch [${this.id}]:`, callbackError);
      }
    }
  }

  /**
   * Forget the process-local closures remembered for this batch once it is
   * terminal, so long-lived dispatching processes do not leak them.
   */
  protected forgetLocalCallbacks(): void {
    this.registry()?.forgetBatch(this.id);
  }

  /**
   * Fire a batch event through the application's event dispatcher when one
   * is bound; bare containers stay silent (same policy as the queue worker).
   */
  protected async fireEvent(event: object): Promise<void> {
    if (!this.app || !this.app.bound('events')) {
      return;
    }

    const dispatcher = this.app.make<{ dispatch(event: object): Promise<any> }>('events');
    await dispatcher.dispatch(event);
  }
}
