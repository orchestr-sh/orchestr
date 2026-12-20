/**
 * ContextDehydrating event
 *
 * Dispatched right before a context snapshot is serialized for transport
 * (queued job payloads). Listeners receive the *outbound copy* of the
 * repository and may add, alter, or remove values on it without touching the
 * live context of the current async scope.
 *
 * Laravel: Illuminate\Log\Context\Events\ContextDehydrating
 */

import type { ContextRepositoryContract } from '@/Log/Context/Contracts/ContextRepository';
import { Event } from '@/Events/Event';

export class ContextDehydrating extends Event {
  constructor(
    /** The outbound repository copy that will be serialized */
    public readonly context: ContextRepositoryContract
  ) {
    super();
  }
}
