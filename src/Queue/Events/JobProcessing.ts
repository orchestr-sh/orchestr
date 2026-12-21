/**
 * JobProcessing Event
 *
 * Dispatched before a job is processed by the worker (and before a sync-driver
 * job runs inline). The ContextServiceProvider listens for it to hydrate the
 * log context embedded in the job's payload, so this event is the seam queued
 * jobs restore their dispatching context through.
 */

import type { Job } from '@/Queue/Job';
import { Event } from '@/Events/Event';

export class JobProcessing extends Event {
  constructor(
    public readonly connectionName: string,
    public readonly job: Job
  ) {
    super();
  }
}
