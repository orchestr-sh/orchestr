/**
 * Redis Event Dispatcher Contract
 *
 * The minimal slice of the event dispatcher the Redis subsystem depends on.
 * Declaring it structurally keeps the Redis module free of a runtime
 * dependency on the Events subsystem while still accepting the real
 * Dispatcher or any test double.
 *
 * Mirrors the `events` dependency of Laravel's Illuminate\Redis connections.
 */

import type { Event } from '@/Events/Event';

export interface RedisEventDispatcher {
  /**
   * Dispatch an event to all registered listeners
   */
  dispatch(event: Event | string, payload?: any[], halt?: boolean): Promise<unknown>;
}
