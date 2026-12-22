/**
 * PendingChainFake
 *
 * Test double for PendingChain, returned by `BusFake.chain()`. It keeps the
 * real builder's fluent surface (`onConnection`, `onQueue`, `delay`, `catch`,
 * `finally`) and stamps the same `_chainJobs` metadata onto the head job, but
 * `dispatch()` records the chain on the bus fake instead of pushing the head
 * onto a queue driver.
 *
 * Mirrors Illuminate\Support\Testing\Fakes\PendingChainFake.
 */

import type { Job } from '@/Queue/Job';
import type { QueueManager } from '@/Queue/QueueManager';
import { PendingChain } from '@/Queue/PendingChain';
import type { BusFake } from './BusFake';

export class PendingChainFake extends PendingChain {
  /**
   * The chain is never dispatched through a manager, so the queue reference
   * the base class would push to stays unused.
   */
  constructor(
    public readonly bus: BusFake,
    jobs: Job[]
  ) {
    super(null as unknown as QueueManager, jobs);
  }

  /**
   * Record the chain on the fake bus: the head job (with its stamped chain
   * metadata) goes to the queued dispatch channel together with the remaining
   * job instances, so `assertChained` can verify membership and order without
   * anything reaching a queue.
   */
  async dispatch(): Promise<string> {
    const firstJob = this.prepareChain();

    return this.bus.recordChain(firstJob, this.jobs.slice(1));
  }
}
