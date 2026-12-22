/**
 * Queue Batching (compatibility surface)
 *
 * Batches now live in the Bus subsystem (`src/Bus/`) because the command bus
 * dispatches and tracks them. These re-exports keep every historical
 * `@/Queue/Batching` import path working; new code should import from
 * `@/Bus` (or the `Bus` facade) directly.
 */

export { Batch } from '@/Bus/Batch';
export type { BatchAttributes, BatchCallback, BatchOptions, LegacyBatchOptions } from '@/Bus/Batch';
export { PendingBatch } from '@/Bus/PendingBatch';
export { BatchFactory } from '@/Bus/BatchFactory';
export { UpdatedBatchJobCounts } from '@/Bus/UpdatedBatchJobCounts';
export type { BatchRepository, StorablePendingBatch } from '@/Bus/BatchRepository';
export { DatabaseBatchRepository } from '@/Bus/DatabaseBatchRepository';
export { InMemoryBatchRepository } from '@/Bus/InMemoryBatchRepository';
export { BatchCallbackRegistry, BATCH_CALLBACK_REGISTRY } from '@/Bus/BatchCallbackRegistry';
export type { BatchCallbackKind, BatchCallbackHandler } from '@/Bus/BatchCallbackRegistry';
export { BATCH_REPOSITORY, resolveBatchRepository, makeBatchRepository } from '@/Bus/BatchRepositoryResolver';
export { BatchDispatched, BatchFinished, BatchCanceled } from '@/Bus/Events';
