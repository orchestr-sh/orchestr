/**
 * Cookie factory contract
 *
 * The cookie-building half of the jar: create a cookie, create one that
 * lasts forever, create one that clears itself. Nothing here knows about
 * responses or the queue.
 *
 * Laravel: Illuminate\Contracts\Cookie\Factory
 */

import type { Cookie, CookieSameSite } from '@/Cookie/Cookie';

export interface CookieFactory {
  /**
   * Build a cookie lasting the given minutes (0 makes a session cookie)
   */
  make(
    name: string,
    value?: string | null,
    minutes?: number,
    path?: string | null,
    domain?: string | null,
    secure?: boolean | null,
    httpOnly?: boolean,
    raw?: boolean,
    sameSite?: CookieSameSite | null
  ): Cookie;

  /**
   * Build a cookie lasting 400 days
   */
  forever(
    name: string,
    value?: string | null,
    path?: string | null,
    domain?: string | null,
    secure?: boolean | null,
    httpOnly?: boolean,
    raw?: boolean,
    sameSite?: CookieSameSite | null
  ): Cookie;

  /**
   * Build a cookie that clears the named one when it is written
   */
  forget(
    name: string,
    path?: string | null,
    domain?: string | null,
    secure?: boolean | null,
    httpOnly?: boolean,
    raw?: boolean,
    sameSite?: CookieSameSite | null
  ): Cookie;
}
