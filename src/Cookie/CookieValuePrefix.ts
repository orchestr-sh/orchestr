/**
 * CookieValuePrefix
 *
 * The name-authentication layer in front of every encrypted cookie value:
 * an HMAC of the cookie name keyed with the encryption key, glued to the
 * front of the plaintext before it is sealed. Decrypting a payload under a
 * different cookie name then fails validation even though the cipher opens
 * cleanly, which is what stops one cookie being replayed as another.
 *
 * Mirrors Illuminate\Cookie\CookieValuePrefix, including the `v2` message
 * suffix, the 40-hex-character SHA-1 HMAC, the `|` separator and the 41
 * character prefix length `remove()` strips.
 *
 * @example
 * ```typescript
 * const sealed = CookieValuePrefix.create('theme', encrypter.getKey()) + 'dark';
 *
 * CookieValuePrefix.validate('theme', sealed, encrypter.getAllKeys()); // 'dark'
 * CookieValuePrefix.validate('other', sealed, encrypter.getAllKeys()); // null
 * ```
 */

import { createHmac } from 'crypto';

export class CookieValuePrefix {
  /**
   * The length of a generated prefix: 40 hex characters plus the `|`
   */
  static readonly LENGTH = 41;

  /**
   * Build the value prefix for a cookie name under an encryption key
   * Laravel: CookieValuePrefix::create()
   */
  static create(cookieName: string, key: Buffer | string): string {
    const mac = createHmac('sha1', key).update(`${cookieName}v2`).digest('hex');

    return `${mac}|`;
  }

  /**
   * Strip the prefix from a decrypted value; the caller is expected to have
   * established the prefix is real (or, as Laravel's CSRF header path does,
   * to accept the offset blindly)
   * Laravel: CookieValuePrefix::remove()
   */
  static remove(cookieValue: string): string {
    return cookieValue.slice(CookieValuePrefix.LENGTH);
  }

  /**
   * Check a decrypted value carries the prefix for its own name under any of
   * the given keys - the current one and the previous ones of a key rotation.
   * Returns the value with the prefix removed, or null when no key matches.
   * Laravel: CookieValuePrefix::validate()
   */
  static validate(cookieName: string, cookieValue: string, keys: ReadonlyArray<Buffer | string>): string | null {
    for (const key of keys) {
      if (cookieValue.startsWith(CookieValuePrefix.create(cookieName, key))) {
        return CookieValuePrefix.remove(cookieValue);
      }
    }

    return null;
  }
}
