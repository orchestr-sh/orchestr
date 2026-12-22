/**
 * BatchCanceled Event
 *
 * Dispatched when a batch is cancelled - explicitly or through the first
 * failure of a batch that does not allow failures.
 * Laravel: Illuminate\Bus\Events\BatchCanceled.
 */

import type { Batch } from '../Batch';

export class BatchCanceled {
  constructor(public readonly batch: Batch) {}
}
