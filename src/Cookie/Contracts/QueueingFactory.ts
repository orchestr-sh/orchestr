/**
 * Queueing cookie jar contract
 *
 * The part Laravel's guards, controllers and middleware actually talk to:
 * cookies parked here travel with the next response the
 * AddQueuedCookiesToResponse middleware finishes, without anyone needing a
 * handle on the transport.
 *
 * Laravel: Illuminate\Contracts\Cookie\QueueingFactory
 */

import type { Cookie, CookieSameSite } from '@/Cookie/Cookie';
import type { CookieFactory } from './Factory';

export interface CookieQueueingFactory extends CookieFactory {
  /**
   * Queue a cookie to send with the next response; either an already-built
   * cookie or the arguments `make()` takes
   */
  queue(...parameters: [Cookie] | Parameters<CookieFactory['make']>): void;

  /**
   * Queue a cookie to expire with the next response
   */
  expire(name: string, path?: string | null, domain?: string | null): void;

  /**
   * The queued cookie for a name (and optionally a path), or the default
   */
  queued(name: string, defaultValue?: Cookie | null, path?: string | null): Cookie | null;

  /**
   * Whether a cookie has been queued
   */
  hasQueued(name: string, path?: string | null): boolean;

  /**
   * Drop a queued cookie (every path, or just the given one)
   */
  unqueue(name: string, path?: string | null): void;

  /**
   * Every queued cookie, in queue order
   */
  getQueuedCookies(): Cookie[];

  /**
   * Empty the queue
   */
  flushQueuedCookies(): this;
}
