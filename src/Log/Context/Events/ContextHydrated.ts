/**
 * ContextHydrated event
 *
 * Dispatched after a serialized snapshot has been restored into the
 * repository, before the code the snapshot travels for (a queued job, say)
 * runs. Listeners receive the hydrated repository itself and can enrich it -
 * a common pattern is pulling the current user id out of the restored hidden
 * context and promoting a normal `user_id` entry.
 *
 * Laravel: Illuminate\Log\Context\Events\ContextHydrated
 */

import type { ContextRepositoryContract } from '@/Log/Context/Contracts/ContextRepository';
import { Event } from '@/Events/Event';

export class ContextHydrated extends Event {
  constructor(
    /** The repository the snapshot was hydrated into */
    public readonly context: ContextRepositoryContract
  ) {
    super();
  }
}
