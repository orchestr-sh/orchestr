/**
 * JobPayload
 *
 * Represents the serialized structure of a job stored in the queue.
 * This is the format that gets stored in the database/redis/etc.
 */

import { randomUUID } from 'crypto';
import type { SerializedLogContext } from '@/Log/Context/Contracts/ContextRepository';
import type { Job } from './Job';
import type { QueueRouteOptions } from './QueueRoutes';
import { isShouldBeUniqueUntilProcessing } from './Contracts/ShouldBeUnique';
import { QueueAttributes } from './Decorators/QueueAttributes';

/**
 * Routing snapshot recorded with a payload: the connection the job was pushed
 * on and the effective queue name that stores it. Structurally the same shape
 * as a class route, widened to the concrete resolved values.
 */
export type JobRouteSnapshot = Required<QueueRouteOptions>;

export interface JobPayloadData {
  uuid: string;
  displayName: string;
  job: string;
  data: Record<string, any>;
  maxTries: number | null;
  maxExceptions: number | null;
  failOnTimeout: boolean;
  backoff: number | number[] | null;
  timeout: number | null;
  retryUntil: number | null;
  attempts: number;
  afterCommit: boolean;
  pushedAt: string;
  /** Cache lock key for ShouldBeUnique jobs, set when the lock is acquired at dispatch */
  lockKey: string | null;
  /** Lock owner token for ShouldBeUnique jobs; the worker releases the lock only if it still matches */
  lockOwner: string | null;
  /** True for ShouldBeUniqueUntilProcessing jobs: the lock is released as soon as the job is popped */
  uniqueUntilProcessing: boolean;
  /**
   * Identifier of the persistent batch this job belongs to, stamped by
   * PendingBatch/Batch.add at dispatch. Workers read it to update the batch
   * record as jobs succeed or fail permanently.
   * Laravel: the batchId carried inside the serialized command data
   */
  batchId: string | null;
  /**
   * Connection/queue the job was routed to at dispatch time - the class route
   * or explicit value that decided where this payload was stored. Snapshot by
   * the queue manager before the push (including delayed and after-commit
   * dispatches), so already-queued jobs are unaffected by later route changes.
   */
  route: JobRouteSnapshot | null;
  /**
   * Snapshot of the dispatching request's log context, added by the
   * ContextServiceProvider's payload modifier while a queued job is created.
   * Laravel: the 'illuminate:log:context' key Queue::createPayloadUsing appends
   */
  'illuminate:log:context'?: SerializedLogContext | null;
}

/**
 * Payload modifier registered through JobPayload.createPayloadUsing(). A
 * modifier receives the freshly created payload (and the job it describes)
 * and returns the payload to store, optionally extended or replaced.
 * Laravel: the callback passed to Queue::createPayloadUsing
 */
export type PayloadModifier = (job: Job, payload: JobPayloadData) => JobPayloadData | Promise<JobPayloadData>;

export class JobPayload {
  /**
   * Registered payload modifiers, applied in registration order
   * Laravel: Illuminate\Queue\Queue::$createPayloadCallbacks
   */
  protected static modifiers: PayloadModifier[] = [];

  /**
   * Register a callback that can inspect/extend every job payload at creation
   * time; pass null to drop all registered callbacks. This is the framework's
   * one serialization extension point, so subsystems never patch individual
   * drivers to smuggle data into payloads.
   * Laravel: Illuminate\Queue\Queue::createPayloadUsing()
   */
  static createPayloadUsing(callback: PayloadModifier | null): void {
    if (callback === null) {
      JobPayload.modifiers = [];
      return;
    }

    JobPayload.modifiers.push(callback);
  }

  /**
   * Create a payload from a job instance. Async because payload modifiers run
   * here, and the log-context modifier serializes the current async scope's
   * snapshot before the job leaves the process.
   */
  static async create(job: Job): Promise<JobPayloadData> {
    // Single metadata reader: decorator-declared behavior lands on the
    // instance before fields are snapshotted, so payloads (and the jobs the
    // worker restores from them) carry effective values, and nothing carries
    // decorator metadata itself. Idempotent when the dispatch path applied it.
    QueueAttributes.applyDefaults(job);

    let payload: JobPayloadData = {
      uuid: job.uuid || randomUUID(),
      displayName: job.displayName(),
      job: job.constructor.name,
      data: job.toJSON(),
      maxTries: job.tries ?? null,
      maxExceptions: job.maxExceptions ?? null,
      failOnTimeout: job.failOnTimeout ?? false,
      backoff: job.backoff ?? null,
      timeout: job.timeout ?? null,
      retryUntil: job.retryUntil ? job.retryUntil.getTime() : null,
      attempts: 0,
      afterCommit: job.afterCommit ?? false,
      pushedAt: new Date().toISOString(),
      lockKey: (job as any)._lockKey ?? null,
      lockOwner: (job as any)._lockOwner ?? null,
      uniqueUntilProcessing: isShouldBeUniqueUntilProcessing(job),
      batchId: (job as any)._batchId ?? (job as any).batchId ?? null,
      route: (job as any)._queueRoute ?? null,
    };

    for (const modifier of JobPayload.modifiers) {
      payload = (await modifier(job, payload)) ?? payload;
    }

    return payload;
  }

  /**
   * Serialize a payload to a JSON string
   */
  static serialize(payload: JobPayloadData): string {
    return JSON.stringify(payload);
  }

  /**
   * Deserialize a JSON string to a payload
   */
  static deserialize(raw: string): JobPayloadData {
    return JSON.parse(raw);
  }
}
