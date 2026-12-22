/**
 * BatchRepository Contract
 *
 * The persistence surface behind {@link Batch}: store, look up, atomically
 * adjust, finish, cancel, delete and prune batch records. Queue workers and
 * dispatching processes coordinate through this contract, so a batch's state
 * survives across processes - Laravel: Illuminate\Contracts\Bus\BatchRepository
 * together with Illuminate\Bus\PrunableBatchRepository (13.48).
 *
 * Orchestr adaptations vs. Laravel:
 * - Every method is async (JavaScript drivers are promise-based).
 * - Timestamps are `Date` objects instead of Carbon instances.
 * - `decrementPendingJobs`/`incrementFailedJobs` return an
 *   {@link UpdatedBatchJobCounts} whose `changed` flag tells the caller
 *   whether the atomic update was actually applied. Guarded updates (never
 *   negative pending counts, never over-counted failures) make completion
 *   callbacks fire exactly once even when workers record a job twice.
 */

import type { Batch } from './Batch';
import type { BatchOptions } from './Batch';
import type { UpdatedBatchJobCounts } from './UpdatedBatchJobCounts';

/**
 * The pending-batch data a repository needs when creating a record: the
 * batch name and its (already function-free) serializable options.
 */
export interface StorablePendingBatch {
  batchName(): string;
  batchOptions(): BatchOptions;
}

export interface BatchRepository {
  /**
   * Retrieve a list of batches, newest first, optionally cursoring on batch ids
   * strictly less than `before`.
   * Laravel: BatchRepository::get()
   */
  get(limit?: number, before?: string | null): Promise<Batch[]>;

  /**
   * Retrieve information about an existing batch, or null when it is gone.
   * Laravel: BatchRepository::find()
   */
  find(batchId: string): Promise<Batch | null>;

  /**
   * Persist a new batch record (with zero counts) for a pending batch. The
   * jobs themselves ride in through `Batch.add()`, which is what makes the
   * batch observable before anything is dispatched.
   * Laravel: BatchRepository::store()
   */
  store(pending: StorablePendingBatch): Promise<Batch>;

  /**
   * Atomically raise the batch's total and pending counts by `amount`.
   * Laravel: BatchRepository::incrementTotalJobs()
   */
  incrementTotalJobs(batchId: string, amount: number): Promise<void>;

  /**
   * Atomically record that one job finished successfully: decrement pending
   * jobs and drop the job id from the failed-job list. The pending count
   * never goes below zero; a suppressed update reports `changed: false`.
   * Laravel: BatchRepository::decrementPendingJobs()
   */
  decrementPendingJobs(batchId: string, jobId: string): Promise<UpdatedBatchJobCounts>;

  /**
   * Atomically record a final job failure: increment the failed count and
   * merge the job id into the failed-job list (each id counted once). Fails
   * for a batch whose jobs have all run report `changed: false`.
   * Laravel: BatchRepository::incrementFailedJobs()
   */
  incrementFailedJobs(batchId: string, jobId: string): Promise<UpdatedBatchJobCounts>;

  /**
   * Mark the batch as finished.
   * Laravel: BatchRepository::markAsFinished()
   */
  markAsFinished(batchId: string): Promise<void>;

  /**
   * Cancel the batch (Laravel records the cancellation and treats the batch
   * as finished so its completion callbacks never re-run).
   * Laravel: BatchRepository::cancel()
   */
  cancel(batchId: string): Promise<void>;

  /**
   * Delete the batch record.
   * Laravel: BatchRepository::delete()
   */
  delete(batchId: string): Promise<void>;

  /**
   * Delete finished batches created before `before`; returns the count.
   * Laravel: PrunableBatchRepository::prune()
   */
  prune(before: Date): Promise<number>;

  /**
   * Delete batches that never finished (dead workers, abandoned queues).
   * Laravel: PrunableBatchRepository::pruneUnfinished()
   */
  pruneUnfinished(before: Date): Promise<number>;

  /**
   * Delete cancelled batches older than `before`.
   * Laravel: PrunableBatchRepository::pruneCancelled()
   */
  pruneCancelled(before: Date): Promise<number>;

  /**
   * Run a callback inside a storage transaction so a partially applied
   * transition (e.g. `Batch.add` failing mid-dispatch) can be rolled back.
   * Laravel: BatchRepository::transaction()
   */
  transaction<T>(callback: () => Promise<T>): Promise<T>;

  /**
   * Roll back every open transaction level of the backing store. Used to
   * abandon unsafe concurrent transitions instead of persisting them.
   * Laravel: BatchRepository::rollBack()
   */
  rollBack(): Promise<void>;
}
