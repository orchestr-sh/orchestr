/**
 * EncryptCookies middleware
 *
 * The confidentiality-and-integrity boundary around application cookies.
 * Incoming cookies are decrypted - through the request's cookie bag - before
 * any downstream middleware or controller reads them, and every cookie the
 * response carries, queued or set directly, is encrypted as its headers are
 * written. Each value is authenticated with a prefix derived from its own
 * cookie name and the encryption key, so a payload cannot be replayed under
 * a different name; payloads from another key, tampered with, or never
 * encrypted at all resolve to "absent" rather than reaching application
 * code or throwing. Cookies excluded with `disableFor` / `EncryptCookies.except`
 * pass through byte-for-byte in both directions, and a key rotation keeps old
 * cookies openable through the encrypter's `getAllKeys()`.
 *
 * Mirrors Illuminate\Cookie\Middleware\EncryptCookies (Laravel 13.48.0).
 *
 * @example
 * ```typescript
 * app.register(EncryptionServiceProvider); // the middleware needs 'encrypter'
 * app.register(CookieServiceProvider); // installs EncryptCookies + queue drain
 *
 * // Cookies without a key (third-party scripts, legacy traffic):
 * EncryptCookies.except(['analytics', 'legacy_ui']);
 * app.make<EncryptCookies>('cookie.encrypt').disableFor('preview_toggle');
 * ```
 */

import type { Encrypter as EncrypterContract } from '@/Encryption/Contracts/Encrypter';
import type { Middleware, NextFunction } from '@/Routing/Pipeline';
import type { Request } from '@/Routing/Request';
import type { Response } from '@/Routing/Response';
import { Cookie } from '@/Cookie/Cookie';
import { CookieValuePrefix } from '@/Cookie/CookieValuePrefix';
import { getGlobalApp } from '@/Support/helpers';

export class EncryptCookies {
  /**
   * The encrypter sealing and opening cookie payloads with
   */
  protected readonly encrypter: EncrypterContract;

  /**
   * Cookie names this instance leaves out of the encryption cycle; the
   * per-app seam (`disableFor`) Laravel's Kernel builds its middleware
   * exclusions from
   */
  protected except: string[] = [];

  /**
   * Cookie names no instance may encrypt - the static, process-wide list
   * Laravel's `EncryptCookies::except()` maintains
   */
  protected static neverEncrypt: string[] = [];

  /**
   * Whether payloads travel JSON-serialised; off by default, which is the
   * raw/non-serialized string path (encryptString-equivalent). On, values
   * that the encrypter supports (structured data inside array-style cookies)
   * survive the round trip as their parsed form.
   */
  protected static shouldSerialize: boolean = false;

  constructor(encrypter: EncrypterContract) {
    this.encrypter = encrypter;
  }

  /**
   * Decrypt the request's cookies on the way in, encrypt the response's
   * cookies as its headers flush - a conversion registered up front, so
   * responses written by a short-circuiting middleware further down are
   * covered too
   * Laravel: EncryptCookies::handle()
   */
  handle(req: Request, res: Response, next: NextFunction) {
    this.encryptOnSend(res);
    this.decryptRequest(req);

    return next();
  }

  /**
   * Disable encryption for the given cookie name(s); excluded cookies are
   * untouched in both directions
   * Laravel: EncryptCookies::disableFor()
   */
  disableFor(name: string | string[]): this {
    this.except.push(...(Array.isArray(name) ? name : [name]));

    return this;
  }

  /**
   * Determine whether encryption has been disabled for the given cookie
   * Laravel: EncryptCookies::isDisabled()
   */
  isDisabled(name: string): boolean {
    return this.except.includes(name) || EncryptCookies.neverEncrypt.includes(name);
  }

  /**
   * Decrypt every non-excluded cookie in the request bag in place. Anything
   * that fails to open - malformed, tampered, foreign-key, foreign-name -
   * becomes null so it reads as absent; no failure ever falls back to the
   * ciphertext, and none escapes as an exception
   * Laravel: EncryptCookies::decrypt()
   */
  protected decryptRequest(req: Request): void {
    for (const [name, value] of Object.entries(req.cookies())) {
      if (this.isDisabled(name)) {
        continue;
      }

      try {
        req.setCookie(name, this.validateValue(name, this.decryptCookie(name, value)));
      } catch {
        // DecryptException is the expected failure (bad payload, wrong key);
        // any other throw comes from a custom encrypter rejecting input, and
        // the answer is the same: the cookie is not trustworthy
        req.setCookie(name, null);
      }
    }
  }

  /**
   * Open a cookie payload; array-style cookies carry one payload per member
   * Laravel: EncryptCookies::decryptCookie()
   */
  protected decryptCookie(name: string, value: any): any {
    if (Array.isArray(value) || (value !== null && typeof value === 'object')) {
      return this.decryptArray(value);
    }

    return this.encrypter.decrypt(value, EncryptCookies.serialized(name));
  }

  /**
   * Decrypt each string member of an array-style cookie, recursing through
   * nested ones; other members (numbers, booleans) carry nothing to open and
   * drop out, as in Laravel
   * Laravel: EncryptCookies::decryptArray()
   */
  protected decryptArray(cookie: any): any {
    const decrypted: any = Array.isArray(cookie) ? [] : {};

    for (const [key, value] of Object.entries(cookie)) {
      if (typeof value === 'string') {
        decrypted[key] = this.encrypter.decrypt(value, EncryptCookies.serialized(key));
      } else if (value !== null && typeof value === 'object') {
        decrypted[key] = this.decryptArray(value);
      }
    }

    return decrypted;
  }

  /**
   * Remove and authenticate the cookie-name prefix from a decrypted value;
   * a value sealed for another name (or another key) fails validation and
   * reads as absent. Array values are validated member by member under the
   * `name[index]` identity Laravel uses.
   * Laravel: EncryptCookies::validateValue()
   */
  protected validateValue(key: string, value: any): any {
    if (Array.isArray(value) || (value !== null && typeof value === 'object')) {
      return this.validateArray(key, value);
    }

    if (typeof value !== 'string') {
      return null;
    }

    return CookieValuePrefix.validate(key, value, this.encrypter.getAllKeys());
  }

  protected validateArray(key: string, value: any): any {
    const validated: any = Array.isArray(value) ? [] : {};

    for (const [index, subValue] of Object.entries(value)) {
      validated[index] = this.validateValue(`${key}[${index}]`, subValue);
    }

    return validated;
  }

  /**
   * Register the outgoing half of the boundary: when the response's headers
   * are written - after the queue has drained and every beforeSend callback
   * has added its cookies - each non-excluded cookie is sealed exactly once,
   * keeping all of its attributes
   * Laravel: EncryptCookies::encrypt()
   */
  protected encryptOnSend(res: Response): void {
    res.transformCookies((cookies) => cookies.map((cookie) => this.encryptCookie(cookie)));
  }

  /**
   * Rebuild a cookie with its prefixed value encrypted, attributes intact
   * Laravel: EncryptCookies::encrypt() + duplicate()
   */
  protected encryptCookie(cookie: Cookie): Cookie {
    if (this.isDisabled(cookie.name)) {
      return cookie;
    }

    const prefixed = CookieValuePrefix.create(cookie.name, this.encrypter.getKey()) + cookie.value;

    return new Cookie(
      cookie.name,
      this.encrypter.encrypt(prefixed, EncryptCookies.serialized(cookie.name)),
      cookie.toOptions()
    );
  }

  /**
   * Indicate that the given cookies should never be encrypted, by every
   * instance, for the life of the process
   * Laravel: EncryptCookies::except()
   */
  static except(cookies: string | string[]): void {
    const names = Array.isArray(cookies) ? cookies : [cookies];

    EncryptCookies.neverEncrypt = [...new Set([...EncryptCookies.neverEncrypt, ...names])];
  }

  /**
   * Send cookie payloads through the encrypter's serialisation layer, so
   * structured values survive decryption as objects/arrays
   * Laravel: EncryptCookies::$serialize (set by subclasses / bootstrap)
   */
  static serialize(value: boolean = true): void {
    EncryptCookies.shouldSerialize = value;
  }

  /**
   * Whether the payload for the given cookie travels serialized; the name is
   * accepted for Laravel's per-cookie extension point
   * Laravel: EncryptCookies::serialized()
   */
  static serialized(name?: string): boolean {
    return EncryptCookies.shouldSerialize;
  }

  /**
   * Drop the middleware's global state - exclusions and the serialisation
   * flag - so tests and long-running workers start each phase clean
   * Laravel: EncryptCookies::flushState()
   */
  static flushState(): void {
    EncryptCookies.neverEncrypt = [];
    EncryptCookies.shouldSerialize = false;
  }
}

/**
 * Instances resolved for encrypters the container hands out, so per-instance
 * state (disableFor) is stable across requests of one application
 */
const resolvedInstances = new WeakMap<EncrypterContract, EncryptCookies>();

/**
 * Build the middleware over an explicit instance - the seam for tests and for
 * apps that construct their own EncryptCookies
 */
export function makeEncryptCookies(instance: EncryptCookies): Middleware {
  const middleware: Middleware = (req, res, next) => instance.handle(req, res, next);

  return middleware;
}

/**
 * The application's EncryptCookies instance: the container's 'cookie.encrypt'
 * binding when there is one, else one built over the bound 'encrypter' (and
 * remembered per encrypter). Null when no encryption has been configured -
 * the middleware then passes requests through unencrypted rather than
 * failing them.
 */
export function resolveEncryptCookies(): EncryptCookies | null {
  const app = getGlobalApp();

  if (!app) {
    return null;
  }

  if (app.bound('cookie.encrypt')) {
    try {
      return app.make<EncryptCookies>('cookie.encrypt');
    } catch {
      return null;
    }
  }

  if (!app.bound('encrypter')) {
    return null;
  }

  try {
    const encrypter = app.make<EncrypterContract>('encrypter');
    let instance = resolvedInstances.get(encrypter);

    if (!instance) {
      instance = new EncryptCookies(encrypter);
      resolvedInstances.set(encrypter, instance);
    }

    return instance;
  } catch {
    return null;
  }
}

/**
 * The container-resolved encryption middleware, ready for the Kernel's web
 * stack; passes requests straight through while no encrypter is bound
 * Laravel: the web group's EncryptCookies entry
 */
export const EncryptCookiesMiddleware: Middleware = (req, res, next) => {
  const encryptCookies = resolveEncryptCookies();

  return encryptCookies ? encryptCookies.handle(req, res, next) : next();
};
