import { QueueAttributes } from './QueueAttributes';

/**
 * Queue Decorator
 *
 * Declares the default queue name for a job class - the decorator equivalent
 * of Laravel 13's queue routing attributes and of setting `job.queue` on every
 * instance.
 *
 * An explicit queue argument (`push(job, queue)` / `later(d, job, queue)`), a
 * pending-dispatch `onQueue()`, or an instance property wins over the
 * decorator; the decorator wins over `Queue.route(...)` class routes and
 * connection default queues.
 *
 * @example
 * ```typescript
 * @Queue('imports')
 * class ImportJob extends Job {
 *   async handle(): Promise<void> {}
 * }
 * ```
 */
export function Queue(queue: string): ClassDecorator {
  return QueueAttributes.define('queue', queue);
}
