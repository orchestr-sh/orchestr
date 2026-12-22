import type { ConcurrencyTimeout } from './Contracts/Driver';
/**
 * Shared helpers for the concurrency drivers.
 */
import { DeferredCallback } from './DeferredCallback';
import { ConcurrencyException } from './Exceptions/ConcurrencyException';

/**
 * Convert the public timeout (seconds, matching Laravel's seconds-based
 * Concurrency API) to milliseconds, rejecting nonsense values. `null`/
 * `undefined` means "no timeout budget".
 */
export function timeoutToMs(timeout: ConcurrencyTimeout): number | null {
  if (timeout === null || timeout === undefined) {
    return null;
  }

  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    throw new ConcurrencyException(
      `Concurrency timeout must be a positive number of seconds; received ${String(timeout)}.`
    );
  }

  return Math.max(1, Math.round(timeout * 1000));
}

/**
 * A promise plus its cleanup. Always safe to call dispose() repeatedly.
 * Used for timeout races so a completed task never leaves a live timer
 * (vitest would hang otherwise).
 */
export interface ManagedTimeout {
  /** Rejects with makeError() once the budget elapses; no-op without a budget. */
  promise<T>(value: Promise<T>, makeError: () => Error): Promise<T>;
  dispose(): void;
}

export function managedTimeout(timeoutMs: number | null): ManagedTimeout {
  let timer: ReturnType<typeof setTimeout> | null = null;

  return {
    promise<T>(value: Promise<T>, makeError: () => Error): Promise<T> {
      if (timeoutMs === null) {
        return value;
      }

      const budget = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(makeError()), timeoutMs);
      });

      // Once the race resolves on the value side, a later rejection from the
      // budget promise must not surface as an unhandled rejection.
      budget.catch(() => undefined);

      return Promise.race([value, budget]).finally(() => this.dispose()) as Promise<T>;
    },
    dispose(): void {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/**
 * Shared `defer(tasks)` implementation: the tasks run (concurrently, per the
 * driver) when the active scope terminates; the registry awaits the group and
 * reports any failure through the exception/log plumbing.
 */
export function sharedDefer(
  registry: { push(callback: DeferredCallback): void },
  run: () => Promise<unknown>,
  options: { name?: string; always?: boolean }
): DeferredCallback {
  const callback = new DeferredCallback(
    () =>
      run().then(
        () => undefined,
        (error) => {
          throw error;
        }
      ),
    options.name,
    options.always ?? false
  );

  registry.push(callback);

  return callback;
}

/**
 * Await every task promise, but return the first *chronological* rejection
 * after all have settled - siblings are given the abort signal to terminate
 * their resources, so a failing task never leaves children or workers running
 * behind a late answer.
 */
export async function settleFirstError<T>(
  tasks: Array<Promise<T>>,
  abort: () => void
): Promise<{ ok: true; values: T[] } | { ok: false; error: unknown }> {
  let firstError: unknown;

  let sawError = false;

  const guarded = tasks.map((task) =>
    task.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => {
        if (!sawError) {
          sawError = true;
          firstError = error;
        }
        abort();
        return { ok: false as const };
      }
    )
  );

  const settled = await Promise.all(guarded);

  if (sawError) {
    return { ok: false, error: firstError };
  }

  return { ok: true, values: settled.map((entry) => (entry as { ok: true; value: T }).value) };
}
