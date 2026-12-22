import { QueueAttributes } from './QueueAttributes';

/**
 * FailOnTimeout Decorator
 *
 * Declares what the worker does when a job runs past its timeout: `true`
 * marks the job failed (the port's historic behaviour), `false` releases it
 * back for another attempt until tries/retry-until run out. Mirrors Laravel
 * 13's `Illuminate\Queue\Attributes\FailOnTimeout`.
 *
 * An explicit instance `failOnTimeout = true` always wins. Because the `Job`
 * base class defaults the property to `false`, opting *out* of failing is only
 * expressible through the decorator - `@FailOnTimeout(false)` - which is the
 * documented difference from the PHP attribute (see the header note in
 * `QueueAttributes`).
 *
 * @example
 * ```typescript
 * @Tries(3)
 * @Backoff(30)
 * @Timeout(10)
 * @FailOnTimeout(false) // timed-out attempts retry instead of dying
 * class ThumbnailJob extends Job {
 *   async handle(): Promise<void> {}
 * }
 * ```
 */
export function FailOnTimeout(fail: boolean = true): ClassDecorator {
  if (typeof fail !== 'boolean') {
    throw new Error('@FailOnTimeout expects a boolean.');
  }

  return QueueAttributes.define('failOnTimeout', fail);
}
