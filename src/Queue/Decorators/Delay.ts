import { QueueAttributes } from './QueueAttributes';

/**
 * Delay Decorator
 *
 * Declares how long a job waits before it becomes available - the decorator
 * equivalent of setting `job.delay` (seconds or an absolute `Date`) on every
 * instance. A pending-dispatch `delay()` or instance property overrides it,
 * and an explicit `Queue.later(delay, job)` argument always wins.
 *
 * Difference from PHP attributes: Laravel has no `#[Delay]` attribute; this is
 * Orchestr's declarative spelling of the `$delay` property, added for parity
 * with the rest of the decorator set.
 *
 * @example
 * ```typescript
 * @Delay(60)
 * class ReminderJob extends Job {
 *   async handle(): Promise<void> {}
 * }
 * ```
 */
export function Delay(delay: number | Date): ClassDecorator {
  return QueueAttributes.define('delay', delay);
}
