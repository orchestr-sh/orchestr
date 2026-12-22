/**
 * Queueing Dispatcher Contract
 *
 * Extends the plain command bus with the queue-aware entry points: pushing a
 * command onto a queue and creating batches. Laravel:
 * Illuminate\Contracts\Bus\QueueingDispatcher.
 */

import type { PendingBatch } from '@/Queue/Batching/PendingBatch';
import type { Job } from '@/Queue/Job';
import type { DispatcherContract } from './Dispatcher';

export interface QueueingDispatcherContract extends DispatcherContract {
  /**
   * Dispatch a command to its appropriate handler behind a queue
   *
   * @returns The queued job id
   */
  dispatchToQueue(command: object): Promise<string>;

  /**
   * Create a new batch of queueable jobs
   */
  batch(jobs: Job[]): PendingBatch;
}
