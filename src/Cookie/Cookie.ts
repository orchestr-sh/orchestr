/**
 * Cookie
 *
 * The framework's cookie value object: a name, a value and every attribute
 * that decides where the cookie is sent and how long it lives. It is pure
 * data - serialisation lives in ./serialize and writing to the transport
 * lives in Response - so the same cookie can be queued by the jar, attached
 * to a response, asserted on by tests or handed between subsystems without
 * any of them re-inventing the attribute rules.
 *
 * Mirrors Illuminate\Cookie\Cookie (on top of
 * Symfony\Component\HttpFoundation\Cookie), including the two lifetimes
 * Laravel distinguishes: a session cookie (no expiry at all) and a timed one
 * (an `Expires` instant plus the matching `Max-Age`).
 *
 * @example
 * ```typescript
 * const cookie = Cookie.create('theme', 'dark', 60); // one hour
 * cookie.isExpired(); // false
 * cookie.maxAge; // 3600
 *
 * Cookie.expired('theme'); // already gone: Max-Age=0 plus a past Expires
 * ```
 */

import { serializeCookie } from './serialize';

/**
 * Cookie SameSite policy, spelled the way it is written into the header
 */
export type CookieSameSite = 'Strict' | 'Lax' | 'None';

/**
 * The attributes a cookie can carry. `maxAge` is in seconds, `expires` the
 * absolute instant; leaving both out produces a session cookie.
 */
export interface CookieOptions {
  /** Lifetime in seconds, written as `Max-Age` (0 expires the cookie) */
  maxAge?: number;
  /** Domain the cookie is scoped to */
  domain?: string;
  /** Path the cookie is sent for; `/` unless stated otherwise */
  path?: string;
  /** Absolute expiry instant, written as `Expires` */
  expires?: Date;
  /** Keep the cookie away from JavaScript */
  httpOnly?: boolean;
  /** Send the cookie over HTTPS only */
  secure?: boolean;
  /** Cross-site sending policy */
  sameSite?: CookieSameSite | null;
  /** Write the value verbatim instead of percent-encoding it */
  raw?: boolean;
}

/**
 * Laravel's "forever" cookie lives for 400 days (576000 minutes) - the
 * longest lifetime browsers accept for a persistent cookie
 */
export const FOREVER_MINUTES = 576000;

/**
 * Minutes per hour, the unit every factory method converts from
 */
const SECONDS_PER_MINUTE = 60;

/**
 * SameSite values, normalised to the header's capitalisation. Anything else
 * is dropped, exactly like Symfony's cookie constructor does.
 */
const SAME_SITE_VALUES: Record<string, CookieSameSite> = {
  strict: 'Strict',
  lax: 'Lax',
  none: 'None',
};

export class Cookie {
  /**
   * The cookie's name
   */
  public readonly name: string;

  /**
   * The cookie's value; an absent value is written as an empty string, which
   * is how browsers read "clear me"
   */
  public readonly value: string;

  /**
   * Path the cookie is scoped to (`/` unless stated otherwise)
   */
  public readonly path: string;

  /**
   * Domain the cookie is scoped to; omitted from the header when unset
   */
  public readonly domain?: string;

  /**
   * Seconds until expiry, written as `Max-Age`; undefined for a session cookie
   */
  public readonly maxAge?: number;

  /**
   * Absolute expiry instant, written as `Expires`; undefined for a session cookie
   */
  public readonly expires?: Date;

  /**
   * Whether the cookie is hidden from JavaScript
   */
  public readonly httpOnly?: boolean;

  /**
   * Whether the cookie is HTTPS-only
   */
  public readonly secure?: boolean;

  /**
   * The cross-site policy
   */
  public readonly sameSite?: CookieSameSite;

  /**
   * Whether the value is written verbatim instead of percent-encoded
   */
  public readonly raw: boolean;

  constructor(name: string, value: string | null = '', options: CookieOptions = {}) {
    this.name = name;
    this.value = value ?? '';
    this.path = options.path === undefined ? '/' : options.path;
    this.domain = options.domain;
    this.maxAge = options.maxAge;
    this.expires = options.expires;
    this.httpOnly = options.httpOnly;
    this.sameSite = normaliseSameSite(options.sameSite);
    // SameSite=None is only honoured by browsers over HTTPS, so the flag
    // implies Secure rather than contradicting it
    this.secure = this.sameSite === 'None' ? true : options.secure;
    this.raw = options.raw === true;
  }

  /**
   * Create a cookie lasting the given minutes; 0 (the default) makes a
   * session cookie that dies with the browser, negative values make an
   * already-expired one.
   * Laravel: Illuminate\Cookie\Cookie::create()
   *
   * @example
   * ```typescript
   * Cookie.create('cart', '3 items', 120); // two hours
   * ```
   */
  static create(
    name: string,
    value: string | null = '',
    minutes: number = 0,
    path?: string,
    domain?: string,
    secure?: boolean,
    httpOnly: boolean = true,
    raw: boolean = false,
    sameSite?: CookieSameSite | null
  ): Cookie {
    return new Cookie(name, value, timed(minutes, { path, domain, secure, httpOnly, raw, sameSite }));
  }

  /**
   * Create a cookie that lasts "forever" (400 days, the browser ceiling)
   * Laravel: Illuminate\Cookie\Cookie::forever()
   */
  static forever(
    name: string,
    value: string | null = '',
    path?: string,
    domain?: string,
    secure?: boolean,
    httpOnly: boolean = true,
    raw: boolean = false,
    sameSite?: CookieSameSite | null
  ): Cookie {
    return Cookie.create(name, value, FOREVER_MINUTES, path, domain, secure, httpOnly, raw, sameSite);
  }

  /**
   * Create a cookie that is already expired: clearing one means writing an
   * empty value with `Max-Age=0` and an `Expires` date in the past
   * Laravel: Illuminate\Cookie\Cookie::expired()
   */
  static expired(
    name: string,
    path?: string,
    domain?: string,
    secure?: boolean,
    httpOnly: boolean = true,
    raw: boolean = false,
    sameSite?: CookieSameSite | null
  ): Cookie {
    return new Cookie(name, '', { path, domain, secure, httpOnly, raw, sameSite, maxAge: 0, expires: new Date(0) });
  }

  /**
   * A copy carrying the given attributes over the current ones
   * Laravel: Symfony's Cookie::with* / Illuminate's SetableCookieInterface
   */
  with(options: CookieOptions): Cookie {
    return new Cookie(this.name, this.value, { ...this.toOptions(), ...options });
  }

  /**
   * The attributes as a plain bag, the shape `Response.cookie()` takes
   */
  toOptions(): CookieOptions {
    const options: CookieOptions = { path: this.path, raw: this.raw };

    if (this.domain !== undefined) {
      options.domain = this.domain;
    }

    if (this.maxAge !== undefined) {
      options.maxAge = this.maxAge;
    }

    if (this.expires !== undefined) {
      options.expires = this.expires;
    }

    if (this.httpOnly !== undefined) {
      options.httpOnly = this.httpOnly;
    }

    if (this.secure !== undefined) {
      options.secure = this.secure;
    }

    if (this.sameSite !== undefined) {
      options.sameSite = this.sameSite;
    }

    return options;
  }

  /**
   * Whether the cookie is gone by the given moment; a session cookie never is
   * Laravel: Symfony's Cookie::isExpired()
   */
  isExpired(at: Date = new Date()): boolean {
    return this.expires !== undefined && this.expires.getTime() <= at.getTime();
  }

  /**
   * Whether the cookie dies with the browser instead of at an instant
   */
  isSessionCookie(): boolean {
    return this.expires === undefined;
  }

  /**
   * The Set-Cookie value this cookie serialises to
   * Laravel: Cookie::__toString()
   */
  toString(): string {
    return serializeCookie(this);
  }

  /**
   * Two cookies address the same browser slot when name, path and domain
   * match; that is the identity the queue and the response key by
   * Laravel: ResponseHeaderBag::setCookie() comparison
   */
  sameTarget(other: Cookie): boolean {
    return this.name === other.name && this.path === other.path && (this.domain ?? '') === (other.domain ?? '');
  }
}

/**
 * Turn a minute count into the expiry attributes Laravel's cookie factory
 * derives from it: an instant plus the matching Max-Age, floored at zero so
 * anything in the past reads as "delete me now".
 */
function timed(minutes: number, options: CookieOptions): CookieOptions {
  if (minutes === 0) {
    return options;
  }

  const seconds = minutes * SECONDS_PER_MINUTE;

  return {
    ...options,
    maxAge: seconds > 0 ? seconds : 0,
    expires: new Date(Date.now() + seconds * 1000),
  };
}

/**
 * Accept any capitalisation of a SameSite policy and drop anything else,
 * like Symfony's constructor does
 */
export function normaliseSameSite(value?: string | null): CookieSameSite | undefined {
  if (typeof value !== 'string' || value === '') {
    return undefined;
  }

  return SAME_SITE_VALUES[value.toLowerCase()];
}
