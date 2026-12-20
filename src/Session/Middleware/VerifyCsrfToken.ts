/**
 * VerifyCsrfToken middleware
 *
 * Protects unsafe HTTP methods against cross-site request forgery: the
 * request must present the session's CSRF token via the `_token` input,
 * the `X-CSRF-TOKEN` header or the `X-XSRF-TOKEN` header, or the request
 * is rejected with a 419 (Page Expired) response. Safe methods and URIs
 * listed in `csrf.except` (or passed to makeVerifyCsrfToken) pass through,
 * and every answered request gets the readable `XSRF-TOKEN` cookie so JS
 * HTTP clients can send the token back.
 *
 * Laravel: Illuminate\Foundation\Http\Middleware\VerifyCsrfToken
 */

import { timingSafeEqual } from 'crypto';
import type { Encrypter as EncrypterContract } from '@/Encryption/Contracts/Encrypter';
import type { Middleware } from '@/Routing/Pipeline';
import type { Request } from '@/Routing/Request';
import type { Response } from '@/Routing/Response';
import type { SessionManager } from '@/Session/SessionManager';
import { CookieValuePrefix } from '@/Cookie/CookieValuePrefix';
import { EncryptCookies } from '@/Cookie/Middleware/EncryptCookies';
import { resolveSessionManager } from '@/Session/Middleware/StartSession';
import { TokenMismatchException } from '@/Session/TokenMismatchException';
import { config, getGlobalApp } from '@/Support/helpers';
import { Str } from '@/Support/Str';

/**
 * Methods that never mutate state and therefore need no token
 * Laravel: VerifyCsrfToken::isReading()
 */
const READ_METHODS = ['GET', 'HEAD', 'OPTIONS', 'TRACE'];

/**
 * The name of the readable cookie JavaScript clients echo back through the
 * X-XSRF-TOKEN header
 * Laravel: VerifyCsrfToken::$cookieName
 */
export const XSRF_COOKIE_NAME = 'XSRF-TOKEN';

export interface CsrfOptions {
  /** Manager supplying cookie attributes; resolved from the container when omitted */
  manager?: () => SessionManager;
  /** Extra URIs excluded from verification, patterned like csrf.except entries */
  except?: string[];
  /** Override the readable XSRF cookie name */
  cookieName?: string;
}

/**
 * Build a CSRF middleware; the options bind it explicitly, otherwise it
 * reads its exclusions from the `csrf` configuration at request time
 */
export function makeVerifyCsrfToken(options: CsrfOptions = {}): Middleware {
  const middleware: Middleware = (req, res, next) => {
    const session = req.session();
    const token = session.token();

    const passes =
      READ_METHODS.includes(req.method.toUpperCase()) ||
      inExceptArray(req, options.except ?? []) ||
      tokensMatch(req, token, options);

    if (passes) {
      // Add the readable token cookie on the way out, like Laravel's
      // addCookieToResponse; deferred to header-flush so a token
      // regenerated during the request (login) is the one the client sees
      res.beforeSend(() => {
        addTokenCookie(res, session.token(), options);
      });

      return next();
    }

    throw new TokenMismatchException();
  };

  return middleware;
}

/**
 * The container/config-driven CSRF middleware, ready for the Kernel's
 * global stack or a route group
 * Laravel: Kernel::$middleware[] / the 'web' group
 */
export const VerifyCsrfToken: Middleware = (req, res, next) => makeVerifyCsrfToken()(req, res, next);

/**
 * Determine whether the request path matches an excluded URI pattern
 * Laravel: VerifyCsrfToken::inExceptArray()
 */
function inExceptArray(req: Request, extraExcepts: string[]): boolean {
  let configured: string[] = [];

  try {
    const value = config('csrf.except', []);

    if (Array.isArray(value)) {
      configured = value as string[];
    }
  } catch {
    // No booted application: only the explicitly configured exclusions apply
  }

  const path = req.path.replace(/^\/+/, '');

  return [...configured, ...extraExcepts].some((pattern) => Str.is(pattern.replace(/^\/+/, ''), path));
}

/**
 * Collect the token presented by the request: `_token` input first, then
 * the CSRF headers
 * Laravel: VerifyCsrfToken::getTokenFromRequest()
 */
function tokenFromRequest(req: Request, options: CsrfOptions): string | undefined {
  const input = req.input('_token');

  if (typeof input === 'string' && input !== '') {
    return input;
  }

  const csrf = req.header('X-CSRF-TOKEN');

  if (csrf) {
    return csrf;
  }

  const xsrf = req.header('X-XSRF-TOKEN');

  return xsrf === undefined ? undefined : readableToken(xsrf, options.cookieName ?? XSRF_COOKIE_NAME);
}

/**
 * The X-XSRF-TOKEN header echoes the readable XSRF-TOKEN cookie back, and
 * with EncryptCookies installed that cookie travels encrypted: Laravel
 * decrypts the header and strips the cookie's name prefix before comparing.
 * A value the application's keys cannot open falls through unchanged - the
 * comparison simply fails rather than answering 500 - so apps without an
 * encrypter (or with a plain header) keep working.
 * Laravel: VerifyCsrfToken::getTokenFromRequest() encrypted-header branch
 */
function readableToken(value: string, cookieName: string): string | undefined {
  const encrypter = resolveEncrypter();

  if (!encrypter) {
    return value;
  }

  try {
    const decrypted = encrypter.decrypt<string>(value, EncryptCookies.serialized(cookieName));

    return CookieValuePrefix.validate(cookieName, decrypted, encrypter.getAllKeys()) ?? value;
  } catch {
    return value;
  }
}

/**
 * The application's encrypter when the container has one; CSRF verification
 * runs without it, treating headers as plain tokens
 */
function resolveEncrypter(): EncrypterContract | null {
  const app = getGlobalApp();

  if (!app || !app.bound('encrypter')) {
    return null;
  }

  try {
    return app.make<EncrypterContract>('encrypter');
  } catch {
    return null;
  }
}

/**
 * Compare the presented token with the session's, in constant time
 * Laravel: hash_equals()
 */
function tokensMatch(req: Request, expected: string, options: CsrfOptions): boolean {
  const provided = tokenFromRequest(req, options);

  if (!provided) {
    return false;
  }

  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);

  return expectedBuffer.length === providedBuffer.length && timingSafeEqual(expectedBuffer, providedBuffer);
}

/**
 * Queue the plain-readable XSRF cookie: the session attributes minus
 * HttpOnly, since client scripts must be able to read it
 * Laravel: VerifyCsrfToken::addCookieToResponse()
 */
function addTokenCookie(res: Response, token: string, options: CsrfOptions): void {
  const manager = resolveManager(options);

  if (manager) {
    res.cookie(options.cookieName ?? XSRF_COOKIE_NAME, token, { ...manager.getCookieOptions(), httpOnly: false });
  } else {
    res.cookie(options.cookieName ?? XSRF_COOKIE_NAME, token, { path: '/', sameSite: 'Lax' });
  }
}

/**
 * Resolve the manager for cookie attributes when the app provides one; the
 * CSRF middleware works without it, falling back to safe defaults
 */
function resolveManager(options: CsrfOptions): SessionManager | null {
  if (options.manager) {
    return options.manager();
  }

  try {
    return resolveSessionManager();
  } catch {
    return null;
  }
}
