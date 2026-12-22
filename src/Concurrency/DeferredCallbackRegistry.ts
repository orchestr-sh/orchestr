/**
 * DeferredCallbackRegistry
 *
 * Holds the `Concurrency.defer(...)` callbacks awaiting their after-response
 * moment. Laravel runs exactly one request per PHP process, so its deferred
 * collection can be process-global; a Node server answers many requests
 * concurrently on one loop, so this registry keys buckets by async scope via
 * AsyncLocalStorage: deferrals registered during a request (or command) land
 * in that request's bucket, execute after its response has been sent, and are
 * never observed by - or run for - another request. Work deferred with no
 * active scope (standalone scripts, queue workers) parks in a process-wide
 * bucket that explicit `flush()` drains, and the console/test shutdown paths
 * call.
 *
 * Failures inside deferred work are reported through the injected reporter
 * (the service provider wires it to the exception handler + log) instead of
 * throwing into a response that has already been sent.
 *
 * Laravel: Illuminate\Support\Defer\DeferredCallbackCollection + the
 * application's terminating callbacks.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DeferredCallbackRegistryContract } from './Contracts/DeferredCallbackRegistry';
import { DeferredCallback } from './DeferredCallback';

/**
 * Called once per deferred callback that throws; must not throw itself.
 * Laravel: rescue($callback, report: true).
 */
export type DeferredFailureReporter = (error: unknown, callback: DeferredCallback) => void;

export class DeferredCallbackRegistry implements DeferredCallbackRegistryContract {
  /**
   * One bucket per active async scope (request/command); `null` store marks
   * "no scope", where pushes fall through to the process-wide bucket.
   */
  private readonly storage = new AsyncLocalStorage<DeferredCallback[]>();

  /**
   * Callbacks deferred outside any tracked scope, drained by explicit flush().
   */
  private readonly global: DeferredCallback[] = [];

  private reporter: DeferredFailureReporter = (error, callback) => {
    console.error(`Deferred task [${callback.name}] failed:`, error);
  };

  /**
   * Replace the failure reporter (the service provider routes reports through
   * the exception handler and the log).
   */
  setReporter(reporter: DeferredFailureReporter): this {
    this.reporter = reporter;
    return this;
  }

  /**
   * Register a callback into the currently active scope's bucket.
   */
  push(callback: DeferredCallback): void {
    const bucket = this.storage.getStore();

    (bucket ?? this.global).push(callback);
  }

  /**
   * Run `fn` with a fresh bucket; once it settles, drain that bucket.
   *
   * On success every pending callback runs; when `fn` fails (or `success()`
   * answers false, e.g. HTTP status >= 400) only callbacks marked `always`
   * run. A callback error never replaces the scope's own outcome - it is
   * reported and execution continues.
   */
  async scope<T>(fn: () => T | Promise<T>, success?: () => boolean): Promise<T> {
    const bucket: DeferredCallback[] = [];

    let result: T;

    let ok = true;

    try {
      result = await this.storage.run(bucket, fn);

      ok = success === undefined || success();
    } catch (error) {
      ok = false;

      // Re-enter the bucket's async context so work deferred *by* a deferred
      // callback lands in this same drain instead of the process-wide bucket.
      await this.storage.run(bucket, () => this.drain(bucket, (callback) => callback.always));

      throw error;
    }

    await this.storage.run(bucket, () => this.drain(bucket, (callback) => ok || callback.always));

    return result;
  }

  /**
   * Drain the active scope's bucket - or the process-wide bucket when called
   * with no scope active. Awaits every callback, reporting failures.
   */
  async flush(when?: (callback: DeferredCallback) => boolean): Promise<void> {
    const bucket = this.storage.getStore();

    if (bucket) {
      await this.drain(bucket, when);
      return;
    }

    await this.drain(this.global, when);
  }

  /**
   * Callbacks still waiting to run in the active scope (plus the
   * process-wide bucket when none is active).
   */
  pending(): DeferredCallback[] {
    return [...(this.storage.getStore() ?? this.global)];
  }

  /**
   * Remove every callback with the given name from the active bucket.
   * Laravel: DeferredCallbackCollection::forget()
   */
  forget(name: string): void {
    const bucket = this.storage.getStore() ?? this.global;

    for (let index = bucket.length - 1; index >= 0; index--) {
      if (bucket[index].name === name) {
        bucket.splice(index, 1);
      }
    }
  }

  /**
   * Shift and run callbacks until the bucket is empty. Callbacks that defer
   * more work themselves are picked up by the same drain, the way Laravel's
   * collection re-invokes while its stack is non-empty.
   */
  private async drain(bucket: DeferredCallback[], when?: (callback: DeferredCallback) => boolean): Promise<void> {
    while (bucket.length > 0) {
      const callback = bucket.shift()!;

      if (when && !when(callback)) {
        continue;
      }

      try {
        await callback.run();
      } catch (error) {
        this.reporter(error, callback);
      }
    }
  }
}
