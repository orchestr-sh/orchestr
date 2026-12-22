import { QueueAttributes } from './QueueAttributes';

/**
 * DeleteWhenMissingModels Decorator
 *
 * Declares that a job holding deleted (missing) models should be deleted
 * instead of run - the decorator equivalent of Laravel 13's
 * `Illuminate\Queue\Attributes\DeleteWhenMissingModels`.
 *
 * With the decorator, every model in the job's payload serializes through the
 * existing model serializer (`toObject()`) into a missing-aware
 * `{ _type: 'Model' }` reference that records the model class, primary key,
 * and whether its row existed at dispatch time. When the worker restores a
 * payload containing a missing reference, it deletes the job quietly (no
 * failed record, `handle()` never runs). Without the decorator the same
 * reference fails the job with a `MissingModelException`, mirroring Laravel's
 * throw-versus-delete split.
 *
 * Difference from PHP attributes: models serialize inline in this port (there
 * is no restore-time re-hydration by key), so "missing" means the model had no
 * primary key or `exists === false` when the payload was created.
 *
 * @example
 * ```typescript
 * @DeleteWhenMissingModels()
 * class SendReceipt extends Job {
 *   constructor(public order: Ensemble) {
 *     super();
 *   }
 *
 *   async handle(): Promise<void> {}
 * }
 * ```
 */
export function DeleteWhenMissingModels(deleteWhenMissing: boolean = true): ClassDecorator {
  if (typeof deleteWhenMissing !== 'boolean') {
    throw new Error('@DeleteWhenMissingModels expects a boolean.');
  }

  return QueueAttributes.define('deleteWhenMissingModels', deleteWhenMissing);
}
