/**
 * PendingBatch
 *
 * Fluent builder for creating a batch of jobs. Dispatching now goes through
 * the persistent batch subsystem (ticket 057): the batch record is stored in
 * the `queue.batching` repository *before* any job is pushed, every payload
 * carries the batch id, and workers update the same record as jobs finish.
 *
 * Mirrors Laravel's Illuminate\Bus\PendingBatch (13.48). Orchestr adaptation:
 * callbacks are either registered names (persisted in the batch options, so
 * any worker process can resolve and fire them) or plain functions, which
 * live in the process-local {@link BatchCallbackRegistry} - JavaScript
 * closures are never serialized as executable code.
 *
 * @example
 * ```typescript
 * // Named callbacks: register in every process that should fire them
 * Bus.registerBatchCallback('csv:done', (batch) => console.log(`done: ${batch.name}`));
 *
 * const batch = await Bus.batch([
 *   new ImportCSVRow(1),
 *   new ImportCSVRow(2),
 *   new ImportCSVRow(3),
 * ])
 *   .name('Import CSV')
 *   .then('csv:done')                                // serializable registration
 *   .then((batch) => console.log('local'))           // process-local closure
 *   .catch((batch, error) => console.error('Failed:', error))
 *   .finally((batch) => console.log('Batch finished'))
 *   .progress((batch) => console.log(`${batch.progress()}%`))
 *   .allowFailures()
 *   .onQueue('imports')
 *   .dispatch();
 * ```
 */

import type { Application } from '@/Foundation/Application';
import type { Job } from '@/Queue/Job';
import type { BatchCallback, BatchOptions } from './Batch';
import type { Batch } from './Batch';
import type { BatchCallbackHandler, BatchCallbackKind } from './BatchCallbackRegistry';
import type { BatchRepository } from './BatchRepository';
import { BatchCallbackRegistry } from './BatchCallbackRegistry';
import { resolveBatchRepository } from './BatchRepositoryResolver';
import { BatchDispatched } from './Events/BatchDispatched';

export class PendingBatch {
  protected _name: string = '';
  protected _connection?: string;
  protected _queue?: string;
  protected _beforeCallbacks: BatchCallback[] = [];
  protected _progressCallbacks: BatchCallback[] = [];
  protected _thenCallbacks: BatchCallback[] = [];
  protected _catchCallbacks: BatchCallback[] = [];
  protected _failureCallbacks: BatchCallback[] = [];
  protected _finallyCallbacks: BatchCallback[] = [];
  protected _allowFailures: boolean = false;
  protected _customOptions: Record<string, any> = {};

  constructor(
    protected app: Application,
    protected jobs: Job[]
  ) {}

  /**
   * Set the name for the batch
   */
  name(name: string): this {
    this._name = name;
    return this;
  }

  /**
   * Add jobs to the (not yet dispatched) pending batch
   * Laravel: PendingBatch::add()
   */
  add(jobs: Job | Job[]): this {
    this.jobs.push(...(Array.isArray(jobs) ? jobs : [jobs]));
    return this;
  }

  /**
   * Set the connection for all jobs in the batch
   */
  onConnection(connection: string): this {
    this._connection = connection;
    return this;
  }

  /**
   * Set the queue for all jobs in the batch
   */
  onQueue(queue: string): this {
    this._queue = queue;
    return this;
  }

  /**
   * Register a callback fired right after the batch record is stored
   * Laravel: PendingBatch::before()
   */
  before(callback: BatchCallback): this {
    this._beforeCallbacks.push(callback);
    return this;
  }

  /**
   * Register a callback fired after every recorded job (success, and failure
   * on allowFailures batches)
   * Laravel: PendingBatch::progress()
   */
  progress(callback: BatchCallback): this {
    this._progressCallbacks.push(callback);
    return this;
  }

  /**
   * Register a callback for when all jobs in the batch complete successfully
   * Laravel: PendingBatch::then()
   */
  then(callback: BatchCallback): this {
    this._thenCallbacks.push(callback);
    return this;
  }

  /**
   * Register a callback fired after the first failing job in the batch
   * Laravel: PendingBatch::catch()
   */
  catch(callback: BatchCallback): this {
    this._catchCallbacks.push(callback);
    return this;
  }

  /**
   * Register a callback fired for every failure on an allowFailures batch
   * Laravel: PendingBatch::allowFailures($callbacks)
   */
  failure(callback: BatchCallback): this {
    this._failureCallbacks.push(callback);
    return this;
  }

  /**
   * Register a callback for when the batch finishes (success or failure)
   */
  finally(callback: BatchCallback): this {
    this._finallyCallbacks.push(callback);
    return this;
  }

  /**
   * Indicate that the batch should not be cancelled when a job fails.
   * Passing callback(s) additionally registers per-failure callbacks, as
   * Laravel 12+ does with `allowFailures($callback)`.
   */
  allowFailures(param: boolean | BatchCallback | BatchCallback[] = true): this {
    if (typeof param !== 'boolean') {
      for (const callback of Array.isArray(param) ? param : [param]) {
        this._failureCallbacks.push(callback);
      }

      this._allowFailures = true;
      return this;
    }

    this._allowFailures = param;
    return this;
  }

  /**
   * Add additional (persisted) data into the batch's options array
   * Laravel: PendingBatch::withOption()
   */
  withOption(key: string, value: any): this {
    this._customOptions[key] = value;
    return this;
  }

  /**
   * The batch name, as the repository stores it
   */
  batchName(): string {
    return this._name;
  }

  /**
   * Whether the pending batch allows job failures without cancelling
   */
  allowsFailures(): boolean {
    return this._allowFailures;
  }

  /**
   * The serializable options persisted with the batch record: custom data,
   * allowFailures, connection/queue, and only the *named* callback entries.
   * Function callbacks are process-local and stay out of storage.
   */
  batchOptions(): BatchOptions {
    const options: BatchOptions = { ...this._customOptions };

    const namesOnly = (callbacks: BatchCallback[]): string[] | undefined => {
      const names = callbacks.filter((callback) => typeof callback === 'string') as string[];
      return names.length > 0 ? names : undefined;
    };

    const before = namesOnly(this._beforeCallbacks);
    const progress = namesOnly(this._progressCallbacks);
    const then = namesOnly(this._thenCallbacks);
    const catchCallbacks = namesOnly(this._catchCallbacks);
    const failure = namesOnly(this._failureCallbacks);
    const finallyCallbacks = namesOnly(this._finallyCallbacks);

    if (before) options.before = before;
    if (progress) options.progress = progress;
    if (then) options.then = then;
    if (catchCallbacks) options.catch = catchCallbacks;
    if (failure) options.failure = failure;
    if (finallyCallbacks) options.finally = finallyCallbacks;
    if (this._allowFailures) options.allowFailures = true;
    if (this._connection) options.connection = this._connection;
    if (this._queue) options.queue = this._queue;

    return options;
  }

  /**
   * The process-local function callbacks, grouped by kind, keyed for
   * registration into the {@link BatchCallbackRegistry}.
   */
  localCallbacks(): Partial<Record<BatchCallbackKind, BatchCallbackHandler[]>> {
    const fns = (callbacks: BatchCallback[]): BatchCallbackHandler[] =>
      callbacks.filter((callback): callback is BatchCallbackHandler => typeof callback === 'function');

    return {
      before: fns(this._beforeCallbacks),
      progress: fns(this._progressCallbacks),
      then: fns(this._thenCallbacks),
      catch: fns(this._catchCallbacks),
      failure: fns(this._failureCallbacks),
      finally: fns(this._finallyCallbacks),
    };
  }

  /**
   * Apply the fluent connection/queue options onto every job in the batch.
   * Shared with PendingBatchFake (DRY).
   */
  protected applyRouting(): void {
    for (const job of this.jobs) {
      if (this._connection) {
        job.connection = this._connection;
      }
      if (this._queue) {
        job.queue = this._queue;
      }
    }
  }

  /**
   * Dispatch the batch: store the persistent record first (so workers can
   * observe the batch before any job runs), register this process's local
   * callbacks against the new batch id, then add and dispatch the jobs. A
   * failure part-way through deletes the stored record so no orphan batch
   * lingers, matching Laravel's PendingBatch::dispatch().
   */
  async dispatch(): Promise<Batch> {
    const repository: BatchRepository = resolveBatchRepository(this.app);
    const registry = BatchCallbackRegistry.resolve(this.app);

    this.applyRouting();

    let batch: Batch | null = null;

    try {
      batch = await repository.store(this);

      for (const [kind, callbacks] of Object.entries(this.localCallbacks())) {
        if (callbacks && callbacks.length > 0) {
          registry.remember(batch.id, kind as BatchCallbackKind, callbacks);
        }
      }

      await this.runBeforeCallbacks(batch);

      batch = await batch.add(this.jobs);
    } catch (error) {
      if (batch) {
        await repository.delete(batch.id);
        registry.forgetBatch(batch.id);
      }

      throw error;
    }

    await this.fireEvent(new BatchDispatched(batch));

    return batch;
  }

  /**
   * Fire the pending batch's before callbacks against the stored record.
   * Named registrations are resolved through the callback registry, so the
   * dispatching process runs whatever it can resolve (Laravel invokes the
   * serialized closures stored with the batch here).
   * Laravel: PendingBatch::store()
   */
  protected async runBeforeCallbacks(batch: Batch): Promise<void> {
    const registry = BatchCallbackRegistry.resolve(this.app);
    const handlers = [...(this.localCallbacks().before ?? [])];

    for (const entry of this._beforeCallbacks) {
      if (typeof entry === 'string') {
        const resolved = registry.resolve(entry);

        if (resolved) {
          handlers.push(resolved);
        }
      }
    }

    for (const callback of handlers) {
      try {
        await callback(batch);
      } catch (error) {
        console.error('[Bus] Error in batch before callback:', error);
      }
    }
  }

  /**
   * Fire a bus event through the application's event dispatcher when bound
   */
  protected async fireEvent(event: object): Promise<void> {
    if (!this.app || !this.app.bound('events')) {
      return;
    }

    const dispatcher = this.app.make<{ dispatch(event: object): Promise<any> }>('events');
    await dispatcher.dispatch(event);
  }
}
