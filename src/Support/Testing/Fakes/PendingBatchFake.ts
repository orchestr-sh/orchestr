/**
 * PendingBatchFake
 *
 * Test double for PendingBatch, returned by `BusFake.batch()`. It keeps the
 * real builder's fluent surface (`name`, `onConnection`, `onQueue`, `then`,
 * `catch`, `finally`, `progress`, `allowFailures`) so those options remain
 * assertable, but `dispatch()` only records the pending batch on the bus
 * fake: no batch row is written and no job is pushed onto a queue.
 *
 * Mirrors Illuminate\Support\Testing\Fakes\PendingBatchFake.
 */

import type { Batch, BatchCallback, LegacyBatchOptions } from '@/Bus/Batch';
import type { Application } from '@/Foundation/Application';
import type { Job } from '@/Queue/Job';
import { PendingBatch } from '@/Bus/PendingBatch';
import type { BusFake } from './BusFake';

export class PendingBatchFake extends PendingBatch {
  constructor(
    public readonly bus: BusFake,
    jobs: Job[]
  ) {
    // The fake never resolves the queue through the application, so the
    // container reference the base dispatch() would use stays unused.
    super(null as unknown as Application, jobs);
  }

  /**
   * Record the batch on the fake bus (which builds the in-memory Batch and
   * stamps its id onto the jobs) without touching database or queue. The
   * fluent connection/queue routing is still applied to the jobs, as the real
   * builder would.
   */
  async dispatch(): Promise<Batch> {
    this.applyRouting();

    return this.bus.recordPendingBatch(this);
  }

  /**
   * The batch name set through `name()`
   */
  public recordedName(): string {
    return this._name;
  }

  /**
   * The exact job instances in the batch, in order
   */
  public recordedJobs(): Job[] {
    return this.jobs;
  }

  /**
   * The recorded callback/allow-failures options in the historic
   * `Queue/Batching` shape (registered names included, since the fake never
   * separates them out for storage).
   */
  public recordedOptions(): LegacyBatchOptions {
    return {
      thenCallbacks: this._thenCallbacks as any,
      catchCallbacks: this._catchCallbacks as any,
      finallyCallbacks: this._finallyCallbacks as any,
      allowFailures: this._allowFailures,
    };
  }

  /**
   * Whether `allowFailures()` was requested on the pending batch
   */
  public allowsFailures(): boolean {
    return this._allowFailures;
  }

  /**
   * Callbacks registered for one of the batch's fluent slots
   */
  public callbacksFor(kind: 'then' | 'catch' | 'finally' | 'progress' | 'failure' | 'before'): BatchCallback[] {
    switch (kind) {
      case 'then':
        return [...this._thenCallbacks];
      case 'catch':
        return [...this._catchCallbacks];
      case 'finally':
        return [...this._finallyCallbacks];
      case 'progress':
        return [...this._progressCallbacks];
      case 'failure':
        return [...this._failureCallbacks];
      default:
        return [...this._beforeCallbacks];
    }
  }
}
