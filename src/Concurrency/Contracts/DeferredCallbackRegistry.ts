/**
 * Deferred callback registry contract
 *
 * The seam the HTTP kernel and console kernel use to scope and flush deferred
 * work, imported as a type only so Foundation never depends on the Concurrency
 * subsystem at runtime (same pattern as the log-context repository contract).
 */

import type { DeferredCallback } from '../DeferredCallback';

export interface DeferredCallbackRegistryContract {
  /**
   * Run `fn` inside a fresh deferred scope: tasks deferred within it are
   * isolated from other concurrent scopes and execute (awaited) once `fn`
   * has settled - i.e. after the response has been sent for HTTP requests.
   */
  scope<T>(fn: () => T | Promise<T>, success?: () => boolean): Promise<T>;

  /** Register a callback in the current scope (or the process-wide one). */
  push(callback: DeferredCallback): void;

  /** Run every pending callback in the current scope, exactly once. */
  flush(when?: (callback: DeferredCallback) => boolean): Promise<void>;
}
