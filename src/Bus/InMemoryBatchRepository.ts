/**
 * InMemoryBatchRepository
 *
 * The same guarded, transition-counting batch storage as
 * {@link DatabaseBatchRepository}, backed by an in-process Map. It is the
 * `queue.batching` fallback for applications without a database configured
 * (and the storage behind test doubles), so batch records, counts, options
 * and callbacks keep working within one process exactly as they do against
 * the database - they simply do not survive the process.
 *
 * Every mutation runs synchronously against the map, which in JavaScript's
 * single-threaded model is inherently atomic.
 */

import { randomUUID } from 'crypto';
import type { BatchOptions } from './Batch';
import type { Batch } from './Batch';
import type { BatchFactory } from './BatchFactory';
import type { BatchRepository, StorablePendingBatch } from './BatchRepository';
import { UpdatedBatchJobCounts } from './UpdatedBatchJobCounts';

/** A stored batch record (mirrors the database row's columns) */
export interface StoredBatchRow {
  id: string;
  name: string;
  total_jobs: number;
  pending_jobs: number;
  failed_jobs: number;
  failed_job_ids: string[];
  options: BatchOptions;
  cancelled_at: number | null;
  created_at: number;
  finished_at: number | null;
}

export class InMemoryBatchRepository implements BatchRepository {
  protected rows: Map<string, StoredBatchRow>;

  /**
   * Passing `rows` lets several repository instances share one process-local
   * store - the in-memory analogue of several applications (or tests faking
   * separate processes) talking to the same database.
   */
  constructor(
    protected factory: BatchFactory,
    rows?: Map<string, StoredBatchRow>
  ) {
    this.rows = rows ?? new Map<string, StoredBatchRow>();
  }

  /** The shared row store (for building sibling repositories) */
  get storage(): Map<string, StoredBatchRow> {
    return this.rows;
  }

  async get(limit: number = 50, before: string | null = null): Promise<Batch[]> {
    return this.sorted(before)
      .slice(0, limit)
      .map((row) => this.toBatch(row));
  }

  async find(batchId: string): Promise<Batch | null> {
    const row = this.rows.get(batchId);
    return row ? this.toBatch(row) : null;
  }

  async store(pending: StorablePendingBatch): Promise<Batch> {
    return this.storeSync(pending);
  }

  /**
   * Synchronous store variant. Like Laravel's BatchRepositoryFake, the test
   * surface can seed the job counts immediately (nothing will ever "add" to
   * a fake batch through the worker path), while real dispatching stores an
   * empty batch and fills it through `Batch.add()`.
   */
  storeSync(pending: StorablePendingBatch, initialJobCount: number = 0): Batch {
    const id = randomUUID();
    const now = Math.floor(Date.now() / 1000);

    this.rows.set(id, {
      id,
      name: pending.batchName(),
      total_jobs: initialJobCount,
      pending_jobs: initialJobCount,
      failed_jobs: 0,
      failed_job_ids: [],
      options: JSON.parse(JSON.stringify(pending.batchOptions() ?? {})),
      cancelled_at: null,
      created_at: now,
      finished_at: null,
    });

    const stored = this.rows.get(id);

    if (!stored) {
      throw new Error(`Batch [${id}] could not be read back after being stored.`);
    }

    return this.toBatch(stored);
  }

  async incrementTotalJobs(batchId: string, amount: number): Promise<void> {
    const row = this.rows.get(batchId);

    if (!row) {
      return;
    }

    row.total_jobs += amount;
    row.pending_jobs += amount;
  }

  async decrementPendingJobs(batchId: string, jobId: string): Promise<UpdatedBatchJobCounts> {
    return this.updateAtomic(batchId, (row) => {
      if (row.pending_jobs <= 0) {
        return null;
      }

      row.pending_jobs -= 1;
      row.failed_job_ids = row.failed_job_ids.filter((id) => id !== jobId);

      return true;
    });
  }

  async incrementFailedJobs(batchId: string, jobId: string): Promise<UpdatedBatchJobCounts> {
    return this.updateAtomic(batchId, (row) => {
      if (row.pending_jobs - row.failed_jobs <= 0) {
        return null;
      }

      row.failed_jobs += 1;

      if (!row.failed_job_ids.includes(jobId)) {
        row.failed_job_ids.push(jobId);
      }

      return true;
    });
  }

  async markAsFinished(batchId: string): Promise<void> {
    const row = this.rows.get(batchId);

    if (row) {
      row.finished_at = Math.floor(Date.now() / 1000);
    }
  }

  async cancel(batchId: string): Promise<void> {
    const row = this.rows.get(batchId);

    if (row) {
      const now = Math.floor(Date.now() / 1000);
      row.cancelled_at = now;
      row.finished_at = now;
    }
  }

  async delete(batchId: string): Promise<void> {
    this.rows.delete(batchId);
  }

  async prune(before: Date): Promise<number> {
    return this.removeWhere((row) => row.finished_at !== null && row.finished_at < epoch(before));
  }

  async pruneUnfinished(before: Date): Promise<number> {
    return this.removeWhere((row) => row.finished_at === null && row.created_at < epoch(before));
  }

  async pruneCancelled(before: Date): Promise<number> {
    return this.removeWhere((row) => row.cancelled_at !== null && row.created_at < epoch(before));
  }

  /**
   * Single-threaded storage: mutations inside the callback are already
   * atomic, so the transaction is a plain pass-through.
   */
  async transaction<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }

  async rollBack(): Promise<void> {
    // No transactional storage to unwind
  }

  /**
   * All currently stored batches, newest id first (inspection helper)
   */
  all(): Batch[] {
    return this.sorted(null).map((row) => this.toBatch(row));
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  protected sorted(before: string | null): StoredBatchRow[] {
    return Array.from(this.rows.values())
      .filter((row) => before === null || row.id < before)
      .sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  protected updateAtomic(batchId: string, mutate: (row: StoredBatchRow) => boolean | null): UpdatedBatchJobCounts {
    const row = this.rows.get(batchId);

    if (!row) {
      return new UpdatedBatchJobCounts(0, 0, false);
    }

    const changed = mutate(row) === true;

    return new UpdatedBatchJobCounts(row.pending_jobs, row.failed_jobs, changed);
  }

  protected removeWhere(predicate: (row: StoredBatchRow) => boolean): number {
    let deleted = 0;

    for (const [id, row] of this.rows) {
      if (predicate(row)) {
        this.rows.delete(id);
        deleted += 1;
      }
    }

    return deleted;
  }

  protected toBatch(row: StoredBatchRow): Batch {
    return this.factory.make(this, {
      id: row.id,
      name: row.name,
      totalJobs: row.total_jobs,
      pendingJobs: row.pending_jobs,
      failedJobs: row.failed_jobs,
      failedJobIds: [...row.failed_job_ids],
      options: JSON.parse(JSON.stringify(row.options ?? {})),
      createdAt: new Date(row.created_at * 1000),
      cancelledAt: row.cancelled_at === null ? null : new Date(row.cancelled_at * 1000),
      finishedAt: row.finished_at === null ? null : new Date(row.finished_at * 1000),
    });
  }
}

function epoch(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}
