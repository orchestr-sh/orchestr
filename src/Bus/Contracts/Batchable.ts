/**
 * Batchable Contract
 *
 * Shape of commands/jobs that can participate in a batch dispatched through
 * `Bus.batch(...)` (Laravel: the `Illuminate\Bus\Batchable` trait). The batch
 * id is stamped by `PendingBatch.dispatch()`; `uniqueId()` lets a job dedupe
 * itself within a batch and `handleBatchNotFound()` runs when a batched job is
 * processed after its batch record is gone.
 *
 * @example
 * ```typescript
 * class ImportRow extends Job implements Batchable {
 *   public batchId?: string;
 *
 *   uniqueId(): string {
 *     return `row-${this.rowNumber}`;
 *   }
 * }
 * ```
 */

/**
 * Minimal batch handle: the in-memory `Batch` from the Queue subsystem
 * satisfies it, and ticket 057's persistent batches will too.
 */
export interface BatchReference {
  readonly id: string;
  readonly name: string;
}

export interface Batchable {
  /** Identifier of the batch this job belongs to */
  batchId?: string;

  /** Optional per-job deduplication id within the batch */
  uniqueId?(): string;

  /** Runs when a batched job is processed but its batch record is missing */
  handleBatchNotFound?(batch: BatchReference | null): void | Promise<void>;
}

/**
 * Type guard for batchable commands.
 *
 * Structurally recognised: a declared `uniqueId()`/`handleBatchNotFound()`
 * method, or a (pending) `batchId` stamp from a batch dispatch. Underscore
 * names match the internal stamp `PendingBatch` places on jobs today.
 */
export function isBatchable(command: any): command is Batchable {
  if (command === null || typeof command !== 'object') {
    return false;
  }

  return (
    typeof command.uniqueId === 'function' ||
    typeof command.handleBatchNotFound === 'function' ||
    command.batchId !== undefined ||
    (command as any)._batchId !== undefined
  );
}
