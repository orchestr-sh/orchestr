import { QueueAttributes } from './QueueAttributes';

/**
 * MaxExceptions Decorator
 *
 * Declares how many unhandled exceptions the worker tolerates before the job
 * fails for good - the decorator equivalent of Laravel 13's
 * `Illuminate\Queue\Attributes\MaxExceptions`. Unlike `tries`, it only counts
 * exception attempts, so a job released by `release()` or timed out under
 * `@FailOnTimeout(false)` is not charged against it.
 *
 * An explicit instance property overrides the decorator.
 *
 * @example
 * ```typescript
 * @MaxExceptions(2)
 * class ApiSyncJob extends Job {
 *   async handle(): Promise<void> {}
 * }
 * ```
 */
export function MaxExceptions(maxExceptions: number): ClassDecorator {
  if (!Number.isInteger(maxExceptions) || maxExceptions < 0) {
    throw new Error('@MaxExceptions expects a non-negative integer.');
  }

  return QueueAttributes.define('maxExceptions', maxExceptions);
}
