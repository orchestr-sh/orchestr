/**
 * JobProcessed Event
 *
 * Dispatched after a job has been successfully processed.
 */

import type { Job } from '@/Queue/Job';
import { Event } from '@/Events/Event';

export class JobProcessed extends Event {
  constructor(
    public readonly connectionName: string,
    public readonly job: Job
  ) {
    super();
  }
}
