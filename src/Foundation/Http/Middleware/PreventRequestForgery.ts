/**
 * PreventRequestForgery middleware
 *
 * The Laravel 13 shape of CSRF protection: unsafe requests are accepted on
 * origin grounds (`Sec-Fetch-Site: same-origin`, plus `same-site` when
 * `allowSameSite()` is on) without ever carrying a token; when the origin
 * cannot vouch for the request the session token is required instead, read
 * from the `_token` input, the `X-CSRF-TOKEN` header, or the decrypted
 * `X-XSRF-TOKEN` header the readable `XSRF-TOKEN` cookie feeds. A request that
 * fails both checks is rejected with a 419 (Page Expired) - and, in
 * origin-only mode, with the origin mismatch instead of a token comparison.
 *
 * Reading requests (`HEAD`, `GET`, `OPTIONS`), URIs in `csrf.except` / the
 * `except` hooks, and unit-test runs are never challenged. Every answered
 * request refreshes the readable `XSRF-TOKEN` cookie with the session's
 * attributes (minus HttpOnly, which is what makes it readable) so SPA clients
 * can echo it back.
 *
 * Laravel: Illuminate\Foundation\Http\Middleware\PreventRequestForgery
 *
 * @example
 * ```typescript
 * import { PreventRequestForgery, PreventRequestForgeryMiddleware } from '@orchestr-sh/orchestr';
 *
 * kernel.use(StartSession, PreventRequestForgeryMiddleware);
 *
 * // Trust the origin for subdomain apps, and stop accepting tokens at all
 * PreventRequestForgery.allowSameSite();
 * PreventRequestForgery.useOriginOnly();
 *
 * // Route-level exclusions, and a clean slate between tests
 * PreventRequestForgery.except(['webhooks/*']);
 * PreventRequestForgery.flushState();
 * ```
 */

import { timingSafeEqual } from 'crypto';
import type { Encrypter as EncrypterContract } from '@/Encryption/Contracts/Encrypter';
import type { Application } from '@/Foundation/Application';
import type { Middleware, NextFunction } from '@/Routing/Pipeline';
import type { Request } from '@/Routing/Request';
import type { Response } from '@/Routing/Response';
import type { SessionManager } from '@/Session/SessionManager';
import { CookieValuePrefix } from '@/Cookie/CookieValuePrefix';
import { EncryptCookies } from '@/Cookie/Middleware/EncryptCookies';
import { OriginMismatchException } from '@/Foundation/Exceptions/OriginMismatchException';
import { TokenMismatchException } from '@/Session/TokenMismatchException';
import { config, getGlobalApp } from '@/Support/helpers';
import { Str } from '@/Support/Str';

/**
 * Methods that never mutate state and therefore need neither an origin nor a
 * token
 * Laravel: PreventRequestForgery::isReading()
 */
const READ_METHODS = ['HEAD', 'GET', 'OPTIONS'];

/**
 * The name of the readable cookie JavaScript clients echo back through the
 * X-XSRF-TOKEN header
 * Laravel: PreventRequestForgery::newCookie()'s cookie name
 */
export const XSRF_COOKIE_NAME = 'XSRF-TOKEN';

export interface RequestForgeryOptions {
  /** Manager supplying cookie attributes; resolved from the container when omitted */
  manager?: () => SessionManager;
  /** URIs this instance excludes from verification, patterned like csrf.except entries */
  except?: string[];
  /** Override the readable XSRF cookie name */
  cookieName?: string;
  /** Set the readable cookie on responses; Laravel's protected $addHttpCookie */
  addCookie?: boolean;
  /** Application supplying the encrypter, session manager and test-mode state */
  app?: () => Application | null;
  /** Encrypter opening X-XSRF-TOKEN payloads; resolved from the container when omitted */
  encrypter?: () => EncrypterContract | null;
  /** Override the unit-test bypass Laravel reads from the application */
  runningUnitTests?: () => boolean;
}

export class PreventRequestForgery {
  /**
   * URIs no instance verifies - the process-wide list Laravel's static
   * `except()` maintains
   * Laravel: PreventRequestForgery::$neverVerify
   */
  protected static neverVerify: string[] = [];

  /**
   * Whether a `Sec-Fetch-Site: same-site` request counts as trusted
   * Laravel: PreventRequestForgery::$allowSameSite
   */
  protected static allowSameSiteRequests: boolean = false;

  /**
   * Whether the origin is the only accepted proof, so a request the origin
   * cannot vouch for is rejected instead of falling back to the token
   * Laravel: PreventRequestForgery::$originOnly
   */
  protected static originOnlyMode: boolean = false;

  /**
   * The seams this instance reads its collaborators from
   */
  protected readonly options: RequestForgeryOptions;

  /**
   * Whether the readable XSRF cookie is written onto responses
   * Laravel: PreventRequestForgery::$addHttpCookie
   */
  protected readonly addHttpCookie: boolean;

  constructor(options: RequestForgeryOptions = {}) {
    this.options = options;
    this.addHttpCookie = options.addCookie ?? true;
  }

  /**
   * Handle an incoming request: pass it when the method reads, the run is a
   * test, the URI is excluded, the origin is trusted, or the token matches -
   * and refresh the readable cookie on the way out
   * Laravel: PreventRequestForgery::handle()
   */
  handle(req: Request, res: Response, next: NextFunction) {
    if (
      this.isReading(req) ||
      this.runningUnitTests() ||
      this.inExceptArray(req) ||
      this.hasValidOrigin(req) ||
      this.tokensMatch(req)
    ) {
      // Deferred to header-flush so a token regenerated during the request
      // (login) is the one the client is handed
      if (this.shouldAddXsrfTokenCookie()) {
        res.beforeSend(() => this.addCookieToResponse(req, res));
      }

      return next();
    }

    throw new TokenMismatchException('CSRF token mismatch.');
  }

  /**
   * Determine if the HTTP request uses a "read" verb
   * Laravel: PreventRequestForgery::isReading()
   */
  protected isReading(req: Request): boolean {
    return READ_METHODS.includes(req.method.toUpperCase());
  }

  /**
   * Determine if the application is running unit tests, the case Laravel
   * exempts so feature tests are not blocked by the middleware they exercise
   * Laravel: PreventRequestForgery::runningUnitTests()
   */
  protected runningUnitTests(): boolean {
    if (this.options.runningUnitTests) {
      return this.options.runningUnitTests();
    }

    const app = this.resolveApp();

    return app !== null && app.runningInConsole() && app.isTesting();
  }

  /**
   * Judge the request by its `Sec-Fetch-Site` header: same-origin is always
   * trusted, same-site only when the app opts in, and in origin-only mode an
   * untrusted origin is the verdict rather than a reason to look for a token
   * Laravel: PreventRequestForgery::hasValidOrigin()
   */
  protected hasValidOrigin(req: Request): boolean {
    const site = req.header('Sec-Fetch-Site');

    if (site === 'same-origin') {
      return true;
    }

    if (site === 'same-site' && PreventRequestForgery.allowSameSiteRequests) {
      return true;
    }

    if (PreventRequestForgery.originOnlyMode) {
      throw new OriginMismatchException('Origin mismatch.');
    }

    return false;
  }

  /**
   * Determine if the session and input CSRF tokens match; the comparison is
   * constant-time and never runs on a length mismatch (Node's
   * timingSafeEqual() throws for those)
   * Laravel: PreventRequestForgery::tokensMatch() / hash_equals()
   */
  protected tokensMatch(req: Request): boolean {
    if (!req.hasSession()) {
      return false;
    }

    return tokensEqual(req.session().token(), this.getTokenFromRequest(req));
  }

  /**
   * Collect the token presented by the request: `_token` input first, then
   * the CSRF headers
   * Laravel: PreventRequestForgery::getTokenFromRequest()
   */
  protected getTokenFromRequest(req: Request): string | undefined {
    const input = req.input('_token');
    const header = typeof input === 'string' && input !== '' ? input : req.header('X-CSRF-TOKEN');

    if (header) {
      return header;
    }

    const xsrf = req.header('X-XSRF-TOKEN');

    return xsrf === undefined ? undefined : this.readableToken(xsrf);
  }

  /**
   * The X-XSRF-TOKEN header echoes the readable XSRF-TOKEN cookie back, and
   * with EncryptCookies installed that cookie travels encrypted: Laravel
   * decrypts the header and strips the cookie's name prefix before comparing.
   * A value the application's keys cannot open falls through unchanged - the
   * comparison simply fails rather than answering 500 - so apps without an
   * encrypter (or with a plain header) keep working.
   * Laravel: PreventRequestForgery::getTokenFromRequest() encrypted-header branch
   */
  protected readableToken(value: string): string | undefined {
    const encrypter = this.resolveEncrypter();

    if (!encrypter) {
      return value;
    }

    const name = this.cookieName();

    try {
      const decrypted = encrypter.decrypt<string>(value, EncryptCookies.serialized(name));

      return CookieValuePrefix.validate(name, decrypted, encrypter.getAllKeys()) ?? value;
    } catch {
      return value;
    }
  }

  /**
   * Determine if the readable XSRF cookie should reach the response: an
   * origin-only setup never needs it, and clients that were handed no token
   * cannot echo one back
   * Laravel: PreventRequestForgery::shouldAddXsrfTokenCookie()
   */
  public shouldAddXsrfTokenCookie(): boolean {
    if (PreventRequestForgery.originOnlyMode) {
      return false;
    }

    return this.addHttpCookie;
  }

  /**
   * Write the plain-readable XSRF cookie: the session attributes minus
   * HttpOnly, since client scripts must be able to read it
   * Laravel: PreventRequestForgery::addCookieToResponse()
   */
  protected addCookieToResponse(req: Request, res: Response): void {
    if (!req.hasSession()) {
      return;
    }

    this.addTokenCookie(res, req.session().token());
  }

  /**
   * Build the excluded-URI set from the configuration, this instance and the
   * static hooks, and test the request path against it
   * Laravel: PreventRequestForgery::inExceptArray() via the ExcludesPaths concern
   */
  protected inExceptArray(req: Request): boolean {
    const path = withoutLeadingSlash(req.path);

    return [...this.configuredExcepts(), ...(this.options.except ?? []), ...PreventRequestForgery.neverVerify].some(
      (pattern) => Str.is(withoutLeadingSlash(pattern), path)
    );
  }

  /**
   * The `csrf.except` entries; apps that run the middleware without a booted
   * application simply have no configured exclusions
   * Laravel: the app Kernel's $middleware groups' VerifyCsrfToken::$except
   */
  protected configuredExcepts(): string[] {
    let configured: string[] = [];

    try {
      const value = config('csrf.except', []);

      if (Array.isArray(value)) {
        configured = value as string[];
      }
    } catch {
      // No booted application: only the explicitly configured exclusions apply
    }

    return configured;
  }

  /**
   * Queue the readable cookie on the response, taking its attributes from the
   * session manager (the cookie-jar shape Laravel reads from `config('session')`)
   * Laravel: PreventRequestForgery::addCookieToResponse() / newCookie()
   */
  protected addTokenCookie(res: Response, token: string): void {
    const name = this.cookieName();
    const manager = this.resolveManager();

    if (manager) {
      res.cookie(name, token, { ...manager.getCookieOptions(), httpOnly: false });
    } else {
      res.cookie(name, token, { path: '/', sameSite: 'Lax' });
    }
  }

  /**
   * The cookie name the client echoes back through X-XSRF-TOKEN
   */
  protected cookieName(): string {
    return this.options.cookieName ?? XSRF_COOKIE_NAME;
  }

  /**
   * The application the collaborators are resolved from; the middleware works
   * without one, treating headers as plain tokens and using fallback cookie
   * attributes
   */
  protected resolveApp(): Application | null {
    if (this.options.app) {
      return this.options.app();
    }

    return getGlobalApp();
  }

  /**
   * The application's encrypter when the container has one
   */
  protected resolveEncrypter(): EncrypterContract | null {
    if (this.options.encrypter) {
      return this.options.encrypter();
    }

    const app = this.resolveApp();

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
   * The session manager supplying the cookie attributes; null when the app
   * registers none, which leaves the middleware on its safe defaults
   */
  protected resolveManager(): SessionManager | null {
    if (this.options.manager) {
      return this.options.manager();
    }

    const app = this.resolveApp();

    if (!app || !app.bound('session')) {
      return null;
    }

    try {
      return app.make<SessionManager>('session');
    } catch {
      return null;
    }
  }

  /**
   * Indicate that the given URIs should never be verified
   * Laravel: PreventRequestForgery::except()
   */
  static except(uris: string | string[]): void {
    const list = Array.isArray(uris) ? uris : [uris];

    PreventRequestForgery.neverVerify = [...new Set([...PreventRequestForgery.neverVerify, ...list])];
  }

  /**
   * The URIs the static except() hook excluded
   */
  static getExcludedPaths(): string[] {
    return [...PreventRequestForgery.neverVerify];
  }

  /**
   * Indicate that requests from the same site should be allowed
   * Laravel: PreventRequestForgery::allowSameSite()
   */
  static allowSameSite(allow: boolean = true): void {
    PreventRequestForgery.allowSameSiteRequests = allow;
  }

  /**
   * Whether `same-site` requests are trusted
   */
  static get sameSiteAllowed(): boolean {
    return PreventRequestForgery.allowSameSiteRequests;
  }

  /**
   * Indicate that only origin verification should be used: an origin the
   * middleware will not accept is rejected outright instead of being given a
   * token second chance
   * Laravel: PreventRequestForgery::useOriginOnly()
   */
  static useOriginOnly(originOnly: boolean = true): void {
    PreventRequestForgery.originOnlyMode = originOnly;
  }

  /**
   * Read or write the origin-only mode, the seam for code that prefers a
   * property over the method call
   * Laravel: PreventRequestForgery::$originOnly
   */
  static get originOnly(): boolean {
    return PreventRequestForgery.originOnlyMode;
  }

  static set originOnly(originOnly: boolean) {
    PreventRequestForgery.originOnlyMode = originOnly;
  }

  /**
   * Determine if the XSRF-TOKEN payload travels serialized, the same answer
   * the cookie encryption boundary gives for that name
   * Laravel: PreventRequestForgery::serialized()
   */
  static serialized(): boolean {
    return EncryptCookies.serialized(XSRF_COOKIE_NAME);
  }

  /**
   * Drop the middleware's global state - exclusions and both toggles - so
   * tests and long-running workers never inherit an earlier request's setup
   * Laravel: PreventRequestForgery::flushState()
   */
  static flushState(): void {
    PreventRequestForgery.neverVerify = [];
    PreventRequestForgery.allowSameSiteRequests = false;
    PreventRequestForgery.originOnlyMode = false;
  }
}

/**
 * Compare the presented token with the session's, in constant time; lengths
 * that differ cannot match, and are answered before timingSafeEqual() can
 * throw on them
 * Laravel: hash_equals()
 */
function tokensEqual(expected: string | undefined, provided: string | undefined): boolean {
  if (typeof expected !== 'string' || typeof provided !== 'string' || provided === '') {
    return false;
  }

  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);

  return expectedBuffer.length === providedBuffer.length && timingSafeEqual(expectedBuffer, providedBuffer);
}

/**
 * Strip the leading slash(es) a path or pattern carries, so patterns written
 * either way match
 * Laravel: ExcludesPaths::inExceptArray()'s trim($except, '/')
 */
function withoutLeadingSlash(path: string): string {
  return path.replace(/^\/+/, '');
}

/**
 * Build forgery-protection middleware over explicit seams - the path tests and
 * embedders use to pin the encrypter, session manager and configuration instead
 * of the container's global app
 */
export function makePreventRequestForgery(options: RequestForgeryOptions = {}): Middleware {
  const middleware = new PreventRequestForgery(options);
  const handle: Middleware = (req, res, next) => middleware.handle(req, res, next);

  return handle;
}

/**
 * The container/config-driven middleware, ready for the Kernel's global stack
 * or a route group
 * Laravel: the web group's PreventRequestForgery entry
 */
export const PreventRequestForgeryMiddleware: Middleware = (req, res, next) =>
  makePreventRequestForgery()(req, res, next);

/**
 * The name Laravel 11-12 shipped this middleware under, kept as an alias of
 * PreventRequestForgeryMiddleware
 * Laravel: Illuminate\Foundation\Http\Middleware\ValidateCsrfToken
 *
 * @deprecated Use PreventRequestForgery / PreventRequestForgeryMiddleware
 */
export const ValidateCsrfToken: Middleware = PreventRequestForgeryMiddleware;
