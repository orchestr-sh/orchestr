/**
 * PendingBatchFake
 *
 * Test double for PendingBatch, returned by `BusFake.batch()`. It keeps the
 * real builder's fluent surface (`name`, `onConnection`, `onQueue`, `then`,
 * `catch`, `finally`, `allowFailures`) so those options remain assertable, but
 * `dispatch()` only records the pending batch on the bus fake: no batch row is
 * written and no job is pushed onto a queue.
 *
 * Mirrors Illuminate\Support\Testing\Fakes\PendingBatchFake.
 */

import type { Application } from '@/Foundation/Application';
import type { Batch, BatchOptions } from '@/Queue/Batching/Batch';
import type { Job } from '@/Queue/Job';
import { PendingBatch } from '@/Queue/Batching/PendingBatch';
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
   * The recorded callback/allow-failures options, shaped for `Batch`
   */
  public recordedOptions(): BatchOptions {
    return {
      thenCallbacks: this._thenCallbacks,
      catchCallbacks: this._catchCallbacks,
      finallyCallbacks: this._finallyCallbacks,
      allowFailures: this._allowFailures,
    };
  }

  /**
   * Whether `allowFailures()` was requested on the pending batch
   */
  public allowsFailures(): boolean {
    return this._allowFailures;
  }
}
