import { QueueAttributes } from './QueueAttributes';

/**
 * UniqueFor Decorator
 *
 * Declares the lifetime (seconds) of the unique lock the queue acquires at
 * dispatch so duplicates are skipped - the decorator equivalent of Laravel
 * 13's `Illuminate\Queue\Attributes\UniqueFor`.
 *
 * A job is treated as unique when it implements `ShouldBeUnique` *or* declares
 * this decorator (Laravel likewise lets the attribute stand in for the
 * interface). Without `uniqueId()` the lock id falls back to the job's class
 * name, matching Laravel's default. An explicit instance `uniqueFor` overrides
 * the decorator.
 *
 * @example
 * ```typescript
 * @UniqueFor(3600)
 * class RebuildCacheJob extends Job {
 *   async handle(): Promise<void> {}
 * }
 *
 * await RebuildCacheJob.dispatch(); // queues, takes a 1h lock
 * await RebuildCacheJob.dispatch(); // skipped - lock still held
 * ```
 */
export function UniqueFor(seconds: number): ClassDecorator {
  if (!Number.isInteger(seconds) || seconds < 0) {
    throw new Error('@UniqueFor expects a non-negative number of seconds.');
  }

  return QueueAttributes.define('uniqueFor', seconds);
}
