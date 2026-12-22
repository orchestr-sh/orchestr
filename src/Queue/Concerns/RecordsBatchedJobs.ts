/**
 * Batched-job recording concern
 *
 * The shared "a batched job reached a terminal outcome" hook used by the
 * queue worker and the synchronous driver. It resolves the application's
 * batch repository, loads the job's batch (from the `batchId` the dispatch
 * stamped into the payload), and applies exactly one record. Recording is
 * best-effort: a storage hiccup is logged instead of derailing the job loop,
 * and the repository's guarded updates keep the transition idempotent even
 * if the same outcome is recorded twice.
 *
 * Laravel: Illuminate\Queue\CallQueuedHandler's ensure*BatchJobIsRecorded
 * methods, which run for every executed job - including jobs the SyncQueue
 * processes inline.
 */

import type { Batch } from '@/Bus/Batch';
import type { Application } from '@/Foundation/Application';
import type { Job } from '@/Queue/Job';
import type { JobPayloadData } from '@/Queue/JobPayload';
import { resolveBatchRepository } from '@/Bus/BatchRepositoryResolver';

/**
 * Record a job's terminal outcome against its batch.
 *
 * @param app - The application driving execution; recording is skipped for
 * bare driver instances without one.
 * @param payload - The decoded job payload (carries uuid + batchId).
 * @param job - The job instance, consulted for the Batchable
 * `handleBatchNotFound` hook.
 * @param outcome - `success` or `failure` (with the causing error).
 */
export async function recordBatchJobOutcome(
  app: Application | undefined | null,
  payload: JobPayloadData,
  job: Job,
  outcome: { type: 'success' } | { type: 'failure'; error: Error }
): Promise<void> {
  const batchId = payload.batchId ?? null;

  if (!app || !batchId) {
    return;
  }

  const apply = async (batch: Batch): Promise<void> => {
    if (outcome.type === 'success') {
      await batch.recordSuccessfulJob(payload.uuid);
    } else {
      await batch.recordFailedJob(payload.uuid, outcome.error);
    }
  };

  try {
    const batch = await resolveBatchRepository(app).find(batchId);

    if (!batch) {
      // Laravel: the Batchable trait invokes handleBatchNotFound() when a
      // batched job runs after its batch record has been deleted.
      if (typeof (job as any).handleBatchNotFound === 'function') {
        await (job as any).handleBatchNotFound(null);
      }

      return;
    }

    await apply(batch);
  } catch (error) {
    console.error(`[Queue] Failed to record batch [${batchId}] update for job [${job.displayName()}]:`, error);
  }
}
