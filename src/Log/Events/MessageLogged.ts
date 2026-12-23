/**
 * MessageLogged Event
 *
 * Dispatched for every record the LogManager writes, before it reaches its
 * handlers - the seam `Log::listen(...)` and any profiler/debugbar aggregate
 * their log output through.
 * Laravel: Illuminate\Log\Events\MessageLogged
 */

import { Event } from '@/Events/Event';

export class MessageLogged extends Event {
  constructor(
    public readonly level: string,
    public readonly message: string,
    public readonly context: Record<string, any>
  ) {
    super();
  }
}
