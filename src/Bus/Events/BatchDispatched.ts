/**
 * BatchDispatched Event
 *
 * Dispatched when a batch has been stored and its jobs pushed onto the
 * queues. Laravel: Illuminate\Bus\Events\BatchDispatched.
 */

import type { Batch } from '../Batch';

export class BatchDispatched {
  constructor(public readonly batch: Batch) {}
}
