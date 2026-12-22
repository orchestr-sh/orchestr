import { QueueAttributes } from './QueueAttributes';

/**
 * Tries Decorator
 *
 * Declares how many times the worker may attempt the job - the decorator
 * equivalent of Laravel's `$tries` property (`Illuminate\Foundation\Queue`
 * traits). The value reaches the payload as `maxTries` and gates the worker's
 * release-versus-fail decision.
 *
 * An explicit instance property (`public tries = 3`) or a pending-dispatch
 * `tries()` wins over the decorator. Because the `Job` base class defaults
 * `tries` to 1, a decorator replaces only that default - assigning `1` on the
 * instance cannot override a `@Tries(n > 1)` decorator (difference from PHP,
 * where the unassigned property simply does not shadow the attribute).
 *
 * @example
 * ```typescript
 * @Tries(5)
 * @Backoff([10, 30, 60])
 * class SyncJob extends Job {
 *   async handle(): Promise<void> {}
 * }
 * ```
 */
export function Tries(tries: number): ClassDecorator {
  if (!Number.isInteger(tries) || tries < 0) {
    throw new Error('@Tries expects a non-negative integer number of attempts.');
  }

  return QueueAttributes.define('tries', tries);
}
