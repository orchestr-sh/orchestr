/**
 * BatchFactory
 *
 * The single construction point for {@link Batch} instances so repositories
 * (and pending-batch dispatch) build batches with a consistent wiring of the
 * application and repository. Laravel: Illuminate\Bus\BatchFactory.
 */

import type { Application } from '@/Foundation/Application';
import type { BatchAttributes } from './Batch';
import type { BatchRepository } from './BatchRepository';
import { Batch } from './Batch';

export class BatchFactory {
  constructor(protected app: Application | null) {}

  /**
   * Build a batch from stored attributes. `attributes.id` identifies the
   * record; counts/options come straight from storage.
   * Laravel: BatchFactory::make()
   */
  make(repository: BatchRepository, attributes: BatchAttributes): Batch {
    return new Batch(this.app, repository, attributes);
  }
}
