/**
 * UpdatedBatchJobCounts
 *
 * The value object a {@link BatchRepository} hands back after an atomic
 * counter update: the batch's pending and failed job counts *after* the
 * update was applied, plus whether the update actually changed the stored
 * row. `Batch` uses these counts to decide, exactly once, whether the batch
 * finished - even when several workers complete jobs concurrently.
 *
 * Mirrors Laravel's Illuminate\Bus\UpdatedBatchJobCounts. Orchestr addition:
 * `changed` marks transitions that were suppressed by the repository's
 * safety guards (decrementing an already-zero pending count, or counting a
 * failure for a batch whose jobs have all run), which is what makes callback
 * firing and cancel-on-failure idempotent under duplicate records.
 */

export class UpdatedBatchJobCounts {
  constructor(
    /** Number of jobs that have not completed successfully yet */
    public readonly pendingJobs: number = 0,
    /** Number of jobs recorded as failed (still counted as pending) */
    public readonly failedJobs: number = 0,
    /** Whether the repository actually applied the update to the row */
    public readonly changed: boolean = true
  ) {}

  /**
   * Whether every job in the batch has run exactly once: no pending jobs
   * remain beyond the ones that failed.
   * Laravel: UpdatedBatchJobCounts::allJobsHaveRanExactlyOnce()
   */
  allJobsHaveRanExactlyOnce(): boolean {
    return this.pendingJobs - this.failedJobs === 0;
  }
}
