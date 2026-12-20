/**
 * CookieJar
 *
 * Builds cookies from the application's cookie defaults and parks them for
 * the next response. Controllers, guards and middleware hand cookies here
 * instead of needing a handle on the transport; the AddQueuedCookiesToResponse
 * middleware empties the queue onto the response as its headers are written.
 *
 * Queued cookies are keyed by name and path - the identity Laravel uses, and
 * close enough to the one browsers use that `queue('session', 'a', 0, '/admin')`
 * and `queue('session', 'b', 0, '/api')` survive side by side, while
 * re-queueing the same name/path replaces it rather than stacking a duplicate.
 *
 * Mirrors Illuminate\Cookie\CookieJar.
 *
 * @example
 * ```typescript
 * const jar = new CookieJar({ path: '/', same_site: 'Lax' });
 *
 * jar.queue('theme', 'dark', 60 * 24 * 7); // a week, sent with the next response
 * jar.getQueuedCookies().map((cookie) => cookie.name); // ['theme']
 *
 * jar.unqueue('theme');
 * jar.expire('theme'); // queue a clearing cookie instead
 * ```
 */

import type { CookieFactory } from './Contracts/Factory';
import type { CookieQueueingFactory } from './Contracts/QueueingFactory';
import type { CookieSameSite } from './Cookie';
import { Cookie, normaliseSameSite } from './Cookie';

/**
 * The jar's cookie defaults, one key per Laravel `config/session.php` cookie
 * entry this port supports (Laravel reads its defaults from there)
 */
export interface CookieConfig {
  /** Default path applied to cookies that do not name one */
  path: string;
  /** Default domain; omitted from the cookie when unset */
  domain?: string;
  /** Default Secure flag; omitted when unset */
  secure?: boolean;
  /** Default SameSite policy */
  same_site?: CookieSameSite;
}

/**
 * Default configuration merged under whatever the app provides
 */
export const COOKIE_DEFAULTS: CookieConfig = {
  path: '/',
  same_site: 'Lax',
};

export class CookieJar implements CookieQueueingFactory {
  /**
   * The jar's defaults for cookies built without explicit attributes
   */
  protected config: CookieConfig;

  /**
   * Cookies waiting for the next response, keyed by name then by path so the
   * same name can live at several paths (browsers key cookies that way too)
   */
  protected queuedCookies: Map<string, Map<string, Cookie>> = new Map();

  constructor(config: Partial<CookieConfig> = {}) {
    // Undefined entries in the partial must not erase a default the jar
    // still owns (a cookie left without a path would lose Path=/)
    const configured: Partial<CookieConfig> = {};

    if (config.path !== undefined) {
      configured.path = config.path;
    }

    if (config.domain !== undefined) {
      configured.domain = config.domain;
    }

    if (config.secure !== undefined) {
      configured.secure = config.secure;
    }

    if (config.same_site !== undefined) {
      configured.same_site = config.same_site;
    }

    this.config = { ...COOKIE_DEFAULTS, ...configured };
  }

  /**
   * Create a cookie, filling in the jar's defaults for the attributes the
   * caller left out
   * Laravel: CookieJar::make()
   */
  make(
    name: string,
    value: string | null = '',
    minutes: number = 0,
    path?: string | null,
    domain?: string | null,
    secure?: boolean | null,
    httpOnly: boolean = true,
    raw: boolean = false,
    sameSite?: CookieSameSite | null
  ): Cookie {
    const [resolvedPath, resolvedDomain, resolvedSecure, resolvedSameSite] = this.getPathAndDomain(
      path,
      domain,
      secure,
      sameSite
    );

    return Cookie.create(
      name,
      value,
      minutes,
      resolvedPath,
      resolvedDomain,
      resolvedSecure,
      httpOnly,
      raw,
      resolvedSameSite
    );
  }

  /**
   * Create a cookie lasting "forever" (400 days)
   * Laravel: CookieJar::forever()
   */
  forever(
    name: string,
    value: string | null = '',
    path?: string | null,
    domain?: string | null,
    secure?: boolean | null,
    httpOnly: boolean = true,
    raw: boolean = false,
    sameSite?: CookieSameSite | null
  ): Cookie {
    const [resolvedPath, resolvedDomain, resolvedSecure, resolvedSameSite] = this.getPathAndDomain(
      path,
      domain,
      secure,
      sameSite
    );

    return Cookie.forever(name, value, resolvedPath, resolvedDomain, resolvedSecure, httpOnly, raw, resolvedSameSite);
  }

  /**
   * Create a cookie that clears the named one: an empty value, `Max-Age=0`
   * and an `Expires` date in the past, with the path/domain it was set with
   * Laravel: CookieJar::forget()
   */
  forget(
    name: string,
    path?: string | null,
    domain?: string | null,
    secure?: boolean | null,
    httpOnly: boolean = true,
    raw: boolean = false,
    sameSite?: CookieSameSite | null
  ): Cookie {
    const [resolvedPath, resolvedDomain, resolvedSecure, resolvedSameSite] = this.getPathAndDomain(
      path,
      domain,
      secure,
      sameSite
    );

    return Cookie.expired(name, resolvedPath, resolvedDomain, resolvedSecure, httpOnly, raw, resolvedSameSite);
  }

  /**
   * Queue a cookie to send with the next response, given either as a built
   * cookie or as the arguments `make()` takes
   * Laravel: CookieJar::queue()
   */
  queue(cookie: Cookie): void;
  queue(
    name: string,
    value?: string | null,
    minutes?: number,
    path?: string | null,
    domain?: string | null,
    secure?: boolean | null,
    httpOnly?: boolean,
    raw?: boolean,
    sameSite?: CookieSameSite | null
  ): void;
  queue(...parameters: [Cookie] | Parameters<CookieFactory['make']>): void {
    const cookie =
      parameters[0] instanceof Cookie ? parameters[0] : this.make(...(parameters as Parameters<CookieFactory['make']>));

    const paths = this.queuedCookies.get(cookie.name) ?? new Map<string, Cookie>();

    paths.set(cookie.path, cookie);

    this.queuedCookies.set(cookie.name, paths);
  }

  /**
   * Queue a cookie to expire with the next response
   * Laravel: CookieJar::expire()
   */
  expire(name: string, path?: string | null, domain?: string | null): void {
    this.queue(this.forget(name, path, domain));
  }

  /**
   * The queued cookie for a name - the last queued path when no path is
   * given - or the default when nothing matches
   * Laravel: CookieJar::queued()
   */
  queued(name: string, defaultValue: Cookie | null = null, path?: string | null): Cookie | null {
    const paths = this.queuedCookies.get(name);

    if (!paths || paths.size === 0) {
      return defaultValue;
    }

    if (path === undefined || path === null) {
      return last(paths.values()) ?? defaultValue;
    }

    return paths.get(path) ?? defaultValue;
  }

  /**
   * Determine whether a cookie has been queued
   * Laravel: CookieJar::hasQueued()
   */
  hasQueued(name: string, path?: string | null): boolean {
    return this.queued(name, null, path) !== null;
  }

  /**
   * Remove a cookie from the queue: every path it was queued under, or just
   * the given one
   * Laravel: CookieJar::unqueue()
   */
  unqueue(name: string, path?: string | null): void {
    if (path === undefined || path === null) {
      this.queuedCookies.delete(name);

      return;
    }

    const paths = this.queuedCookies.get(name);

    if (!paths) {
      return;
    }

    paths.delete(path);

    if (paths.size === 0) {
      this.queuedCookies.delete(name);
    }
  }

  /**
   * Every cookie queued for the next response, in queue order
   * Laravel: CookieJar::getQueuedCookies()
   */
  getQueuedCookies(): Cookie[] {
    const cookies: Cookie[] = [];

    for (const paths of this.queuedCookies.values()) {
      cookies.push(...paths.values());
    }

    return cookies;
  }

  /**
   * Empty the queue; the middleware calls this as it hands the cookies to a
   * response so nothing leaks into the next request
   * Laravel: CookieJar::flushQueuedCookies()
   */
  flushQueuedCookies(): this {
    this.queuedCookies.clear();

    return this;
  }

  /**
   * Set the defaults cookies are built with
   * Laravel: CookieJar::setDefaultPathAndDomain()
   */
  setDefaultPathAndDomain(
    path: string,
    domain?: string | null,
    secure?: boolean | null,
    sameSite?: CookieSameSite | null
  ): this {
    this.config = {
      path,
      domain: domain ?? undefined,
      secure: secure ?? undefined,
      same_site: normaliseSameSite(sameSite) ?? COOKIE_DEFAULTS.same_site,
    };

    return this;
  }

  /**
   * The jar's current defaults
   */
  getConfig(): CookieConfig {
    return { ...this.config };
  }

  /**
   * Resolve the attributes a cookie takes, preferring what the caller gave
   * over the jar's defaults
   * Laravel: CookieJar::getPathAndDomain()
   */
  protected getPathAndDomain(
    path?: string | null,
    domain?: string | null,
    secure?: boolean | null,
    sameSite?: CookieSameSite | null
  ): [string, string | undefined, boolean | undefined, CookieSameSite | undefined] {
    return [
      path || this.config.path,
      domain || this.config.domain,
      typeof secure === 'boolean' ? secure : this.config.secure,
      normaliseSameSite(sameSite) ?? this.config.same_site,
    ];
  }
}

/**
 * The final entry of an iterator, Laravel's Arr::last for the queued paths
 */
function last<T>(values: Iterable<T>): T | undefined {
  let result: T | undefined;

  for (const value of values) {
    result = value;
  }

  return result;
}
