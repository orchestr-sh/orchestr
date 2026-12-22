/**
 * PendingBatch (compatibility export)
 *
 * The batch builder moved to `src/Bus/PendingBatch.ts` with ticket 057,
 * where dispatching stores the batch through the persistent batch
 * repository. This module re-exports it so historical
 * `@/Queue/Batching/PendingBatch` imports keep working.
 */

export { PendingBatch } from '@/Bus/PendingBatch';
