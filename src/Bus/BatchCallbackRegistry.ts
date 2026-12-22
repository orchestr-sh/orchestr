/**
 * BatchCallbackRegistry
 *
 * Batch callbacks (`then`, `catch`, `finally`, `progress`, `failure`,
 * `before`) cannot be smuggled through the database as executable code the
 * way Laravel serializes PHP closures: JavaScript functions are not safely
 * serializable, and deserializing stored code for execution would be a
 * remote-code-execution vector. This registry is the documented alternative,
 * mirroring the role `laravel/serializable-closure` plays for Laravel.
 *
 * Two registration styles are supported:
 *
 * 1. **Named (serializable) callbacks** - `register('imports:done', fn)`
 *    stores a handler under a string name. `PendingBatch.then('imports:done')`
 *    persists *the name* in the batch row's options, so any worker process
 *    that registered the same name at boot fires it when the transition
 *    happens. This is the only style that survives multi-process workers.
 * 2. **Process-local callbacks** - `PendingBatch.then((batch) => ...)` keeps
 *    the function here, keyed by batch id. It fires in the process that
 *    registered it (the dispatching application, and any worker sharing it),
 *    never in a foreign process, and only for the lifetime of the
 *    application's registry.
 *
 * @example
 * ```typescript
 * // Every worker process registers the handler at boot:
 * Bus.registerBatchCallback('imports:done', (batch) => report(`done: ${batch.name}`));
 *
 * const batch = await Bus.batch(jobs).then('imports:done').dispatch();
 * ```
 */

import type { Application } from '@/Foundation/Application';
import type { Batch } from './Batch';

/** The callback slots a batch supports (Laravel: the PendingBatch option keys) */
export type BatchCallbackKind = 'before' | 'progress' | 'then' | 'catch' | 'failure' | 'finally';

/** A resolved batch callback; failure-flavoured kinds receive the error too */
export type BatchCallbackHandler = (batch: Batch, error?: Error) => unknown;

/** The container binding holding the application's shared registry */
export const BATCH_CALLBACK_REGISTRY = 'bus.batch.callbacks';

export class BatchCallbackRegistry {
  /** Registered named callbacks: name => handler */
  protected named: Map<string, BatchCallbackHandler> = new Map();

  /** Process-local closures awaiting their batch id: key => handlers */
  protected local: Map<string, BatchCallbackHandler[]> = new Map();

  /**
   * Resolve the application's registry, binding one on demand so bare
   * containers (tests, scripts) get the same behaviour.
   * Laravel: the container resolution behind SerializableClosures
   */
  static resolve(app: Application): BatchCallbackRegistry {
    if (app.bound(BATCH_CALLBACK_REGISTRY)) {
      return app.make<BatchCallbackRegistry>(BATCH_CALLBACK_REGISTRY);
    }

    const registry = new BatchCallbackRegistry();
    app.instance(BATCH_CALLBACK_REGISTRY, registry);

    return registry;
  }

  /**
   * Register a named callback usable by any pending batch in this process.
   * Re-registering a name replaces the previous handler.
   */
  register(name: string, callback: BatchCallbackHandler): this {
    this.named.set(name, callback);
    return this;
  }

  /**
   * Determine if a named callback is registered
   */
  has(name: string): boolean {
    return this.named.has(name);
  }

  /**
   * Resolve a named callback, or undefined when this process has not
   * registered it (the documented multi-process requirement).
   */
  resolve(name: string): BatchCallbackHandler | undefined {
    return this.named.get(name);
  }

  /**
   * Remove a named callback
   */
  forget(name: string): boolean {
    return this.named.delete(name);
  }

  /**
   * Remember process-local closures for a batch, grouped per callback kind.
   * Key format: `${batchId}:${kind}`.
   */
  remember(batchId: string, kind: BatchCallbackKind, callbacks: BatchCallbackHandler[]): void {
    if (callbacks.length === 0) {
      return;
    }

    const key = `${batchId}:${kind}`;
    this.local.set(key, [...(this.local.get(key) ?? []), ...callbacks]);
  }

  /**
   * The process-local closures remembered for a batch's callback kind
   */
  locals(batchId: string, kind: BatchCallbackKind): BatchCallbackHandler[] {
    return this.local.get(`${batchId}:${kind}`) ?? [];
  }

  /**
   * Drop every remembered closure for a batch (its record was deleted or it
   * reached a terminal transition, so the closures no longer have a host).
   */
  forgetBatch(batchId: string): void {
    for (const key of this.local.keys()) {
      if (key.startsWith(`${batchId}:`)) {
        this.local.delete(key);
      }
    }
  }

  /**
   * Forget every named and local callback (test isolation helper)
   */
  clear(): void {
    this.named.clear();
    this.local.clear();
  }
}
