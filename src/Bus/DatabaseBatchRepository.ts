/**
 * DatabaseBatchRepository
 *
 * Stores batch state in the configured `queue.batching` database table so
 * dispatchers, workers and console commands across processes share one
 * record. Mirrors Laravel's Illuminate\Bus\DatabaseBatchRepository (13.48).
 *
 * Orchestr adaptations:
 * - Laravel reads the row inside `lockForUpdate()` transactions. Orchestr's
 *   query layer has no row-lock verb yet, so atomicity comes from
 *   expression-based counter statements (`x = x ± ?` through the builder's
 *   increment/decrement) executed first inside the transaction - the update
 *   takes the row's write lock - followed by the read and the failed-job-id
 *   merge. Concurrent transitions therefore serialize at the database, and
 *   `rollBack()` abandons a transition whose transaction failed.
 * - Counter updates are *guarded*: pending never drops below zero and a
 *   fully-run batch never counts another failure. A suppressed update
 *   reports `changed: false` so `Batch` fires completion callbacks exactly
 *   once even under duplicate worker records.
 * - Options are JSON (not PHP-serialized closures): callback arrays hold
 *   registered names only, see `BatchCallbackRegistry`.
 * - Multi-connection contention (several processes on one SQLite file)
 *   surfaces as SQLITE_BUSY/deadlocks; every statement runs through a
 *   bounded retry loop, the same posture as Connection::transaction().
 */

import { randomUUID } from 'crypto';
import type { Connection } from '@/Database/Connection';
import type { BatchOptions } from './Batch';
import type { Batch } from './Batch';
import type { BatchFactory } from './BatchFactory';
import type { BatchRepository, StorablePendingBatch } from './BatchRepository';
import { UpdatedBatchJobCounts } from './UpdatedBatchJobCounts';

/**
 * A stored batch record as it comes back from the database
 */
interface BatchRow {
  id: string;
  name: string;
  total_jobs: number | string;
  pending_jobs: number | string;
  failed_jobs: number | string;
  failed_job_ids: string | null;
  options: string | null;
  cancelled_at: number | string | null;
  created_at: number | string;
  finished_at: number | string | null;
  [column: string]: any;
}

/**
 * Driver error codes signalling lock contention that a bounded retry can
 * survive. Same vocabulary as Connection's deadlock set.
 */
const LOCK_CONTENTION_CODES = new Set([
  '40001',
  '40P01',
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
]);

const LOCK_CONTENTION_ERRNOS = new Set([1205, 1213]);

export class DatabaseBatchRepository implements BatchRepository {
  /** Bounded retries for lock contention between separate connections */
  static readonly DEFAULT_RETRY_ATTEMPTS = 10;

  /** Pause between contention retries, mirroring Connection.deadlockRetryDelayMs */
  static readonly RETRY_DELAY_MS = 50;

  /** Rows deleted per prune statement, like Laravel's chunked prune */
  static readonly PRUNE_CHUNK_SIZE = 1000;

  constructor(
    protected factory: BatchFactory,
    protected connection: Connection,
    protected table: string = 'job_batches',
    protected retryAttempts: number = DatabaseBatchRepository.DEFAULT_RETRY_ATTEMPTS
  ) {}

  /**
   * Retrieve a page of batches, newest id first, optionally only ids below
   * the given cursor. Laravel: DatabaseBatchRepository::get()
   */
  async get(limit: number = 50, before: string | null = null): Promise<Batch[]> {
    const rows = await this.retry(async () => {
      let query = this.connection.table(this.table).orderBy('id', 'desc').limit(limit);

      if (before) {
        query = query.where('id', '<', before);
      }

      return (await query.get()) as unknown as BatchRow[];
    });

    return rows.map((row) => this.toBatch(row));
  }

  /**
   * Retrieve information about an existing batch.
   * Laravel: DatabaseBatchRepository::find()
   */
  async find(batchId: string): Promise<Batch | null> {
    const row = (await this.retry(() =>
      this.connection.table(this.table).where('id', '=', batchId).first()
    )) as unknown as BatchRow | null;

    return row ? this.toBatch(row) : null;
  }

  /**
   * Store a new batch record with zero counts; the jobs arrive through
   * Batch::add(), which is what makes the batch observable to workers before
   * anything is dispatched. Laravel: DatabaseBatchRepository::store()
   */
  async store(pending: StorablePendingBatch): Promise<Batch> {
    const id = randomUUID();

    await this.retry(() =>
      this.connection.table(this.table).insert({
        id,
        name: pending.batchName(),
        total_jobs: 0,
        pending_jobs: 0,
        failed_jobs: 0,
        failed_job_ids: JSON.stringify([]),
        options: this.serialize(pending.batchOptions()),
        cancelled_at: null,
        created_at: Math.floor(Date.now() / 1000),
        finished_at: null,
      })
    );

    const batch = await this.find(id);

    if (!batch) {
      throw new Error(`Batch [${id}] was stored but could not be read back.`);
    }

    return batch;
  }

  /**
   * Atomically raise the batch's total and pending counts.
   * Laravel: DatabaseBatchRepository::incrementTotalJobs()
   */
  async incrementTotalJobs(batchId: string, amount: number): Promise<void> {
    await this.connection.transaction(async (tx) => {
      await tx.table(this.table).where('id', '=', batchId).increment('total_jobs', amount);
      await tx.table(this.table).where('id', '=', batchId).increment('pending_jobs', amount);
    }, this.retryAttempts);
  }

  /**
   * Record a successful job: decrement the pending count (never below zero)
   * and drop the job id from the failed list, so a job that failed and then
   * succeeded on retry leaves the batch accounting consistent.
   * Laravel: DatabaseBatchRepository::decrementPendingJobs()
   */
  async decrementPendingJobs(batchId: string, jobId: string): Promise<UpdatedBatchJobCounts> {
    return this.atomicTransition(
      batchId,
      { column: 'pending_jobs', amount: 1, guard: 'pending_jobs > 0', decrement: true },
      (row) => parseFailedJobIds(row.failed_job_ids).filter((id) => id !== jobId)
    );
  }

  /**
   * Record a final job failure: increment the failed count (each job id
   * listed once) while leaving the pending count alone - a failed job is
   * still pending until it succeeds, which is Laravel's accounting. The
   * guard stops a fully-run batch from counting another failure.
   * Laravel: DatabaseBatchRepository::incrementFailedJobs()
   */
  async incrementFailedJobs(batchId: string, jobId: string): Promise<UpdatedBatchJobCounts> {
    return this.atomicTransition(
      batchId,
      { column: 'failed_jobs', amount: 1, guard: 'pending_jobs > failed_jobs', decrement: false },
      (row) => [...new Set([...parseFailedJobIds(row.failed_job_ids), jobId])]
    );
  }

  /**
   * Mark the batch as finished. Laravel: DatabaseBatchRepository::markAsFinished()
   */
  async markAsFinished(batchId: string): Promise<void> {
    await this.retry(() =>
      this.connection
        .table(this.table)
        .where('id', '=', batchId)
        .update({ finished_at: Math.floor(Date.now() / 1000) })
    );
  }

  /**
   * Cancel the batch: `cancelled_at` records the cancellation and
   * `finished_at` closes the record so completion callbacks cannot re-fire
   * through the cancel path. Laravel: DatabaseBatchRepository::cancel()
   */
  async cancel(batchId: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);

    await this.retry(() =>
      this.connection.table(this.table).where('id', '=', batchId).update({ cancelled_at: now, finished_at: now })
    );
  }

  /**
   * Delete the batch that has the given ID.
   * Laravel: DatabaseBatchRepository::delete()
   */
  async delete(batchId: string): Promise<void> {
    await this.retry(() => this.connection.table(this.table).where('id', '=', batchId).delete());
  }

  /**
   * Prune finished batches older than the given date.
   * Laravel: DatabaseBatchRepository::prune()
   */
  async prune(before: Date): Promise<number> {
    return this.pruneMatching(before, (query) =>
      query.whereNotNull('finished_at').where('finished_at', '<', seconds(before))
    );
  }

  /**
   * Prune batches that never finished, created before the given date.
   * Laravel: DatabaseBatchRepository::pruneUnfinished()
   */
  async pruneUnfinished(before: Date): Promise<number> {
    return this.pruneMatching(before, (query) =>
      query.whereNull('finished_at').where('created_at', '<', seconds(before))
    );
  }

  /**
   * Prune cancelled batches created before the given date.
   * Laravel: DatabaseBatchRepository::pruneCancelled()
   */
  async pruneCancelled(before: Date): Promise<number> {
    return this.pruneMatching(before, (query) =>
      query.whereNotNull('cancelled_at').where('created_at', '<', seconds(before))
    );
  }

  /**
   * Execute a callback within a storage transaction.
   * Laravel: DatabaseBatchRepository::transaction()
   */
  async transaction<T>(callback: () => Promise<T>): Promise<T> {
    return this.connection.transaction(async () => callback(), this.retryAttempts);
  }

  /**
   * Roll back every open transaction level on the backing connection,
   * abandoning unsafe concurrent transitions instead of persisting them.
   * Laravel: DatabaseBatchRepository::rollBack()
   */
  async rollBack(): Promise<void> {
    while (this.connection.getTransactionLevel() > 0) {
      await this.connection.rollback();
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * The shared guarded counter transition. The counter moves in a single
   * expression statement (`x = x ± 1 WHERE <guard>`), which both applies the
   * transition atomically against other connections and takes the row's
   * write lock at the very first statement of the transaction - a
   * read-before-write would risk SQLITE_BUSY_SNAPSHOT upgrade failures on
   * WAL databases and lost merges elsewhere. The follow-up read therefore
   * observes post-update values, and the failed-job-id merge lands in the
   * same transaction. A guard-blocked transition returns the current counts
   * with `changed: false` so callers never re-fire terminal callbacks.
   * Laravel: DatabaseBatchRepository::updateAtomicValues() (lockForUpdate).
   */
  protected async atomicTransition(
    batchId: string,
    counter: { column: string; amount: number; guard: string; decrement: boolean },
    merge: (row: BatchRow) => string[]
  ): Promise<UpdatedBatchJobCounts> {
    return this.connection.transaction(async (tx) => {
      const changed = counter.decrement
        ? await tx
            .table(this.table)
            .where('id', '=', batchId)
            .whereRaw(counter.guard)
            .decrement(counter.column, counter.amount)
        : await tx
            .table(this.table)
            .where('id', '=', batchId)
            .whereRaw(counter.guard)
            .increment(counter.column, counter.amount);

      const row = (await tx.table(this.table).where('id', '=', batchId).first()) as unknown as BatchRow | null;

      if (!row) {
        return new UpdatedBatchJobCounts(0, 0, false);
      }

      if (!changed) {
        return new UpdatedBatchJobCounts(toInt(row.pending_jobs), toInt(row.failed_jobs), false);
      }

      await tx
        .table(this.table)
        .where('id', '=', batchId)
        .update({ failed_job_ids: JSON.stringify(merge(row)) });

      return new UpdatedBatchJobCounts(toInt(row.pending_jobs), toInt(row.failed_jobs), true);
    }, this.retryAttempts);
  }

  /**
   * Chunked delete of every row matching the given predicate, returning the
   * total removed (Laravel loops `limit(1000)->delete()`; orchestr's delete
   * grammar has no LIMIT, so ids are selected then deleted per chunk).
   */
  protected async pruneMatching(
    before: Date,
    build: (query: ReturnType<Connection['table']>) => ReturnType<Connection['table']>
  ): Promise<number> {
    let totalDeleted = 0;

    for (;;) {
      const ids = await this.retry(() =>
        build(this.connection.table(this.table)).limit(DatabaseBatchRepository.PRUNE_CHUNK_SIZE).pluck('id')
      );

      if (ids.length === 0) {
        return totalDeleted;
      }

      const deleted = await this.retry(() => this.connection.table(this.table).whereIn('id', ids).delete());

      totalDeleted += deleted;

      if (ids.length < DatabaseBatchRepository.PRUNE_CHUNK_SIZE) {
        return totalDeleted;
      }
    }
  }

  /**
   * Run a statement, retrying the bounded number of times on lock-contention
   * failures (SQLite busy, deadlock, lock-wait timeout).
   */
  protected async retry<T>(statement: () => Promise<T>): Promise<T> {
    let attempt = 0;

    for (;;) {
      try {
        return await statement();
      } catch (error) {
        attempt += 1;

        if (attempt >= this.retryAttempts || !DatabaseBatchRepository.isLockContention(error)) {
          throw error;
        }

        await new Promise((resolve) => setTimeout(resolve, DatabaseBatchRepository.RETRY_DELAY_MS));
      }
    }
  }

  /**
   * Walk the error cause chain looking for a driver lock-contention code.
   * Same recognition rules as Connection::isDeadlockOrLockTimeout().
   */
  protected static isLockContention(error: unknown): boolean {
    const seen = new Set<unknown>();
    let current: any = error;

    while (current !== null && current !== undefined && !seen.has(current)) {
      seen.add(current);

      if (typeof current.code === 'string' && LOCK_CONTENTION_CODES.has(current.code)) {
        return true;
      }

      if (typeof current.code === 'number' && LOCK_CONTENTION_ERRNOS.has(current.code)) {
        return true;
      }

      if (typeof current.errno === 'number' && LOCK_CONTENTION_ERRNOS.has(current.errno)) {
        return true;
      }

      current = current.cause;
    }

    return false;
  }

  /**
   * Options are stored as JSON. Nothing executable is ever persisted: callback
   * arrays hold registered names, custom options must be JSON-safe.
   */
  protected serialize(options: BatchOptions | null): string | null {
    if (!options || Object.keys(options).length === 0) {
      return null;
    }

    return JSON.stringify(options);
  }

  /**
   * Unserialize stored options; malformed payloads degrade to `{}` (Laravel
   * swallows unserialize failures the same way).
   */
  protected unserialize(raw: string | null): BatchOptions {
    if (!raw) {
      return {};
    }

    try {
      const parsed = JSON.parse(raw);
      return parsed !== null && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  /**
   * Convert the raw row into a Batch through the factory.
   * Laravel: DatabaseBatchRepository::toBatch()
   */
  protected toBatch(row: BatchRow): Batch {
    return this.factory.make(this, {
      id: String(row.id),
      name: row.name ?? '',
      totalJobs: toInt(row.total_jobs),
      pendingJobs: toInt(row.pending_jobs),
      failedJobs: toInt(row.failed_jobs),
      failedJobIds: parseFailedJobIds(row.failed_job_ids),
      options: this.unserialize(row.options ?? null),
      createdAt: new Date(toInt(row.created_at) * 1000),
      cancelledAt:
        row.cancelled_at === null || row.cancelled_at === undefined ? null : new Date(toInt(row.cancelled_at) * 1000),
      finishedAt:
        row.finished_at === null || row.finished_at === undefined ? null : new Date(toInt(row.finished_at) * 1000),
    });
  }
}

function toInt(value: number | string | null | undefined): number {
  return Number(value ?? 0) || 0;
}

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

function parseFailedJobIds(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
