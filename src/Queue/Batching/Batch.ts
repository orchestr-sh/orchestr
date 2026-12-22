/**
 * Batch (compatibility export)
 *
 * The persistent batch implementation moved to `src/Bus/Batch.ts` with
 * ticket 057 (Laravel keeps batches in Illuminate\Bus, and the command bus
 * now owns dispatching them). This module re-exports it so historical
 * `@/Queue/Batching/Batch` imports keep working.
 */

export { Batch } from '@/Bus/Batch';
export type {
  BatchAttributes,
  BatchCallback,
  BatchOptions,
  BatchQueueConnection,
  LegacyBatchOptions,
} from '@/Bus/Batch';
