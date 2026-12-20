/**
 * Cookie serialisation
 *
 * The one place a cookie becomes a `Set-Cookie` header value. Keeping it out
 * of both the value object and the transport means cookies queued by the jar
 * and cookies set straight on a response are written identically, and the
 * raw/expired encoding only has to be reasoned about once.
 *
 * Laravel: Symfony\Component\HttpFoundation\Cookie::__toString()
 */

import type { Cookie } from './Cookie';

/**
 * Render one cookie as a Set-Cookie header value
 */
export function serializeCookie(cookie: Cookie): string {
  const value = cookie.raw ? cookie.value : encodeURIComponent(cookie.value);

  const parts = [`${encodeURIComponent(cookie.name)}=${value}`];

  // Max-Age counts down from the client's clock, so 0 is a meaningful value
  // (expire immediately) rather than something to leave out
  if (cookie.maxAge !== undefined) {
    parts.push(`Max-Age=${cookie.maxAge}`);
  }

  if (cookie.domain) {
    parts.push(`Domain=${cookie.domain}`);
  }

  if (cookie.path) {
    parts.push(`Path=${cookie.path}`);
  }

  if (cookie.expires) {
    parts.push(`Expires=${cookie.expires.toUTCString()}`);
  }

  if (cookie.httpOnly) {
    parts.push('HttpOnly');
  }

  if (cookie.secure) {
    parts.push('Secure');
  }

  if (cookie.sameSite) {
    parts.push(`SameSite=${cookie.sameSite}`);
  }

  return parts.join('; ');
}

/**
 * Render a list of cookies as the Set-Cookie header values to write
 */
export function serializeCookies(cookies: Iterable<Cookie>): string[] {
  return Array.from(cookies, (cookie) => serializeCookie(cookie));
}
