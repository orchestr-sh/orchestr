/**
 * SyncDriver
 *
 * Synchronous queue driver that executes jobs immediately.
 * Useful for local development and testing.
 *
 * Mirrors Laravel's Illuminate\Queue\SyncQueue. Like the async drivers it runs
 * the queued-job context round trip: a payload is created (which lets the
 * ContextServiceProvider snapshot the dispatching context), the job executes
 * inside its own log-context scope, and JobProcessing/JobProcessed fire around
 * the handle() call.
 */

import type { DispatcherContract } from '@/Events/Contracts/Dispatcher';
import type { Application } from '@/Foundation/Application';
import type { ContextRepositoryContract } from '@/Log/Context/Contracts/ContextRepository';
import type { QueueDriver, QueueDriverJob } from '@/Queue/Contracts/QueueDriver';
import type { Job } from '@/Queue/Job';
import type { QueueConnectionConfig } from '@/Queue/QueueManager';
import { Event } from '@/Events/Event';
import { recordBatchJobOutcome } from '@/Queue/Concerns/RecordsBatchedJobs';
import { JobProcessed } from '@/Queue/Events/JobProcessed';
import { JobProcessing } from '@/Queue/Events/JobProcessing';
import { JobPayload, type JobPayloadData } from '@/Queue/JobPayload';

export class SyncDriver implements QueueDriver {
  protected connectionName: string = 'sync';

  constructor(
    protected config: QueueConnectionConfig,
    protected app?: Application
  ) {}

  async size(_queue?: string): Promise<number> {
    return 0;
  }

  async push(job: Job, _queue?: string): Promise<string> {
    // Serialize through the same payload path the durable drivers use, so the
    // queued-job context modifiers capture the dispatching scope's context.
    const payload = await JobPayload.create(job);
    job._payload = payload;

    const run = async (): Promise<string> => {
      // Laravel's SyncQueue pops the just-pushed job and processes it through
      // the handler, firing JobProcessing/JobProcessed around it; the context
      // hydration listener runs on JobProcessing, inside the scope below.
      await this.fireEvent(new JobProcessing(this.connectionName, job));

      try {
        await job.handle();
      } catch (error) {
        if (job.failed) {
          await job.failed(error as Error);
        }

        // Sync execution is its own terminal path: the job will never be
        // retried here, so the batch records the permanent failure before
        // the error surfaces to the caller (Laravel's CallQueuedHandler does
        // the same for jobs the SyncQueue runs).
        await this.recordBatchOutcome(payload, job, error as Error);
        throw error;
      }

      await this.recordBatchOutcome(payload, job);
      await this.fireEvent(new JobProcessed(this.connectionName, job));

      return job.uuid;
    };

    const context = this.context();

    return context ? context.scope(run) : run();
  }

  async pushRaw(_payload: string, _queue?: string, _options?: Record<string, any>): Promise<string> {
    throw new Error('Sync driver does not support pushing raw payloads.');
  }

  async later(_delay: number | Date, job: Job, _queue?: string): Promise<string> {
    return this.push(job);
  }

  async bulk(jobs: Job[], _queue?: string): Promise<void> {
    for (const job of jobs) {
      await this.push(job);
    }
  }

  async pop(_queue?: string): Promise<QueueDriverJob | null> {
    return null;
  }

  async release(_id: string, _delay?: number): Promise<void> {
    // No-op for sync driver
  }

  async delete(_id: string): Promise<void> {
    // No-op for sync driver
  }

  async clear(_queue?: string): Promise<number> {
    return 0;
  }

  getConnectionName(): string {
    return this.connectionName;
  }

  setConnectionName(name: string): void {
    this.connectionName = name;
  }

  getQueue(queue?: string): string {
    return queue || this.config.queue || 'default';
  }

  /**
   * The sync driver runs the job immediately during push; there is no
   * worker that could later release unique-job locks.
   */
  executesInline(): boolean {
    return true;
  }

  /**
   * Apply the job's terminal outcome to its batch, when it belongs to one.
   * Mirrors the worker: only the final outcome is recorded, and a job that
   * called fail() counts as a failure even though handle() returned.
   */
  protected async recordBatchOutcome(payload: JobPayloadData, job: Job, error?: Error): Promise<void> {
    if (error !== undefined) {
      await recordBatchJobOutcome(this.app, payload, job, { type: 'failure', error });
      return;
    }

    if (job.hasFailed()) {
      await recordBatchJobOutcome(this.app, payload, job, { type: 'failure', error: job.failureError() });
      return;
    }

    await recordBatchJobOutcome(this.app, payload, job, { type: 'success' });
  }

  /**
   * Dispatch a queue event through the application's event dispatcher when the
   * driving application has one; a bare driver instance stays silent.
   */
  protected async fireEvent(event: Event): Promise<void> {
    if (!this.app || !this.app.bound('events')) {
      return;
    }

    await this.app.make<DispatcherContract>('events').dispatch(event);
  }

  /**
   * The shared log-context repository, when the driving application registered
   * ContextServiceProvider. Type-only dependency on the contract keeps the
   * Queue subsystem free of Log imports at runtime.
   */
  protected context(): ContextRepositoryContract | null {
    if (!this.app || !this.app.bound('log.context')) {
      return null;
    }

    return this.app.make<ContextRepositoryContract>('log.context');
  }
}
