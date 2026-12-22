import { QueueAttributes } from './QueueAttributes';

/**
 * Timeout Decorator
 *
 * Declares how many seconds a single job run may take before the worker gives
 * up on it - the decorator equivalent of Laravel 13's
 * `Illuminate\Queue\Attributes\Timeout`. On expiry the worker aborts the job's
 * cancellation signal and applies the `@FailOnTimeout` decision.
 *
 * An explicit instance property or a pending-dispatch `timeout()` overrides
 * the decorator; with neither, the framework's 60s field default applies
 * (a value equal to that default on the instance does not count as explicit).
 *
 * @example
 * ```typescript
 * @Timeout(300)
 * class ExportJob extends Job {
 *   async handle(): Promise<void> {}
 * }
 * ```
 */
export function Timeout(timeout: number): ClassDecorator {
  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new Error('@Timeout expects a non-negative number of seconds.');
  }

  return QueueAttributes.define('timeout', timeout);
}
