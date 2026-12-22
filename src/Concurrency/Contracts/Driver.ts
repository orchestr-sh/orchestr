/**
 * Concurrency driver contract
 *
 * Laravel: Illuminate\Contracts\Concurrency\Driver
 *
 * A driver executes a task set and returns results in the caller's original
 * shape (positional results for arrays, the same keys for keyed records).
 * `defer(tasks)` registers the tasks for execution after the current
 * request/command terminates instead of running them now.
 */

import type { DeferredCallback } from '../DeferredCallback';
import type { ConcurrencyTask } from '../Tasks';

/**
 * The task set accepted by run()/defer(): an array of tasks (results come
 * back positionally), a keyed record of tasks (results come back keyed), or a
 * bare single task (answers with an array of one).
 * Laravel: Collection::wrap($tasks)
 */
export type ConcurrencyTaskList = ConcurrencyTask | ConcurrencyTask[] | Record<string, ConcurrencyTask>;

/**
 * Results keep the caller's shape: an array for array input, a record with
 * the same keys for record input.
 */
export type ConcurrencyResult = any[] | Record<string, any>;

/**
 * Timeout budget in seconds; accepts fractional seconds.
 */
export type ConcurrencyTimeout = number | null | undefined;

export interface ConcurrencyDriver {
  /**
   * Run the given tasks concurrently and resolve with their results in the
   * original order/keys. Rejects with a TaskFailedException (task error),
   * TaskTimedOutException (budget exceeded) or TaskSerializationException
   * (unsupported task) naming the offending task key; every task's execution
   * resources are cleaned up before the returned promise settles.
   */
  run(tasks: ConcurrencyTaskList, timeout?: ConcurrencyTimeout): Promise<ConcurrencyResult>;

  /**
   * Defer the tasks: they run (concurrently, per this driver) after the
   * response/command terminates. Returns the registered deferred callback.
   */
  defer(tasks: ConcurrencyTaskList, options?: { name?: string; always?: boolean }): DeferredCallback;

  /**
   * Terminate all in-flight execution resources (workers, children). Safe to
   * call repeatedly; used by application shutdown.
   */
  dispose(): Promise<void>;
}
