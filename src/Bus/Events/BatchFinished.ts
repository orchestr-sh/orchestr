/**
 * BatchFinished Event
 *
 * Dispatched when the last pending job of a batch completed successfully.
 * Laravel: Illuminate\Bus\Events\BatchFinished.
 */

import type { Batch } from '../Batch';

export class BatchFinished {
  constructor(public readonly batch: Batch) {}
}
