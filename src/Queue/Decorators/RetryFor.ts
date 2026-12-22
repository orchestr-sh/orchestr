import { QueueAttributes } from './QueueAttributes';

/**
 * RetryFor Decorator
 *
 * Declares how long (seconds) a failing job keeps being retried, counted from
 * dispatch time - the relative sibling of Laravel's `retryUntil()` /
 * `#[RetryUntil]`. The queue resolves it into an absolute deadline at dispatch
 * and stores it in the payload (`retryUntil`), so the deadline survives
 * serialization and is unaffected by later retries.
 *
 * An explicit instance `retryUntil` Date (or a serialized one restored from a
 * payload) wins over the decorator.
 *
 * Difference from PHP attributes: Laravel exposes `RetryUntil` (absolute);
 * Orchestr additionally accepts this relative spelling because TypeScript
 * class metadata cannot compute timestamps at class-definition time.
 *
 * @example
 * ```typescript
 * @RetryFor(3600) // keep retrying failures for an hour
 * class FeedJob extends Job {
 *   async handle(): Promise<void> {}
 * }
 * ```
 */
export function RetryFor(seconds: number): ClassDecorator {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error('@RetryFor expects a non-negative number of seconds.');
  }

  return QueueAttributes.define('retryFor', seconds);
}
