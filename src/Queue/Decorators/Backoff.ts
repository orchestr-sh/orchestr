import { QueueAttributes } from './QueueAttributes';

/**
 * Backoff Decorator
 *
 * Declares the retry delay (seconds) a released job waits before its next
 * attempt - the decorator equivalent of Laravel 13's
 * `Illuminate\Queue\Attributes\Backoff`. Accepts a fixed number or an array of
 * per-attempt delays; with an array, the last entry repeats for every later
 * attempt.
 *
 * An explicit instance property or a pending-dispatch `backoff()` overrides the
 * decorator.
 *
 * @example
 * ```typescript
 * @Backoff(30)                 // wait 30s between attempts
 * @Backoff([10, 30, 60])       // escalate, then keep waiting 60s
 * class FlakyJob extends Job { ... }
 * ```
 */
export function Backoff(backoff: number | number[]): ClassDecorator {
  const invalid =
    typeof backoff === 'number'
      ? !Number.isFinite(backoff) || backoff < 0
      : !Array.isArray(backoff) || backoff.length === 0 || backoff.some((d) => !Number.isFinite(d) || d < 0);

  if (invalid) {
    throw new Error('@Backoff expects a non-negative number or a non-empty array of non-negative numbers.');
  }

  return QueueAttributes.define('backoff', backoff);
}
