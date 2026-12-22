/**
 * PreventRequestForgery - origin-aware request forgery protection
 *
 * Unsafe requests ride on the origin first: `Sec-Fetch-Site: same-origin` (and
 * `same-site`, when the app opts in) passes without a token; an untrusted
 * origin falls back to the session token via `_token`, `X-CSRF-TOKEN` or the
 * decrypted `X-XSRF-TOKEN` header; origin-only mode rejects instead of falling
 * back. Reading methods, excluded URIs and unit-test runs are never challenged;
 * every answered request refreshes the readable `XSRF-TOKEN` cookie with the
 * session's attributes, and the static hooks reset cleanly.
 *
 * The `VerifyCsrfToken` / `ValidateCsrfToken` aliases keep working over the
 * upgraded implementation.
 */

import { cookieHeader, cookieValue, createApp, handle } from '@tests/Session/support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Application } from '@/Foundation/Application';
import type { Kernel } from '@/Foundation/Http/Kernel';
import type { Router } from '@/Routing/Router';
import { CookieValuePrefix } from '@/Cookie/CookieValuePrefix';
import { EncryptCookies, makeEncryptCookies } from '@/Cookie/Middleware/EncryptCookies';
import { Encrypter } from '@/Encryption/Encrypter';
import { Config } from '@/Foundation/Config/Config';
import { Env } from '@/Foundation/Env/Env';
import { HttpException } from '@/Foundation/Exceptions/HttpException';
import { OriginMismatchException } from '@/Foundation/Exceptions/OriginMismatchException';
import {
  makePreventRequestForgery,
  PreventRequestForgery,
  PreventRequestForgeryMiddleware,
  ValidateCsrfToken,
} from '@/Foundation/Http/Middleware/PreventRequestForgery';
import { makeStartSession } from '@/Session/Middleware/StartSession';
import { makeVerifyCsrfToken, VerifyCsrfToken, XSRF_COOKIE_NAME } from '@/Session/Middleware/VerifyCsrfToken';
import { SessionManager } from '@/Session/SessionManager';
import { ArraySessionStore } from '@/Session/Stores/ArraySessionStore';
import { TokenMismatchException } from '@/Session/TokenMismatchException';

const APP_KEY = 'base64:' + Buffer.alloc(32, 7).toString('base64');

interface Harness {
  app: Application;
  router: Router;
  kernel: Kernel;
  manager: SessionManager;
}

interface BuildOptions {
  except?: string[];
  addCookie?: boolean;
  cookieName?: string;
  encrypter?: Encrypter;
  session?: Record<string, any>;
  /** 'forgery' (default): the new middleware; 'compat': makeVerifyCsrfToken; 'default': the container-driven const */
  middleware?: 'forgery' | 'compat' | 'default';
}

/**
 * A session + forgery-protection stack; the middleware is bound explicitly so
 * no case depends on another one's container state
 */
function build(appConfig: Record<string, any> = {}, options: BuildOptions = {}): Harness {
  const { app, router, kernel } = createApp();
  const manager = new SessionManager({ driver: 'array', ...options.session });

  app.instance('session', manager);

  if (Object.keys(appConfig).length > 0) {
    app.instance('config', new Config(appConfig));
  }

  if (options.encrypter) {
    app.instance('encrypter', options.encrypter);
  }

  kernel.use([
    makeStartSession(manager),
    options.middleware === 'default'
      ? PreventRequestForgeryMiddleware
      : options.middleware === 'compat'
        ? makeVerifyCsrfToken({ manager: () => manager, except: options.except })
        : makePreventRequestForgery({
            manager: () => manager,
            except: options.except,
            addCookie: options.addCookie,
            cookieName: options.cookieName,
          }),
  ]);

  router.get('/balance', () => 'ok');
  router.post('/charge', () => 'charged');
  router.put('/profile', () => 'updated');
  router.delete('/account', () => 'deleted');
  router.post('/webhooks/stripe', () => 'received');
  router.post('/api/ingest', () => 'ingested');
  router.post('/transfer', () => 'moved');

  return { app, router, kernel, manager };
}

/**
 * Boot a session over GET and hand back its session cookie plus the CSRF
 * token, the way a browser form would have received both
 */
async function boot(harness: Harness): Promise<{ headers: Record<string, string>; token: string }> {
  const res = await handle(harness.kernel, 'GET', '/balance');
  const sid = cookieValue(res.cookies, 'orchestr_session')!;
  const token = cookieValue(res.cookies, XSRF_COOKIE_NAME)!;

  return { headers: { cookie: `orchestr_session=${sid}` }, token };
}

/**
 * Seal a token the way the EncryptCookies boundary would: name prefix first,
 * then the application key
 */
function seal(name: string, value: string, encrypter: Encrypter): string {
  return encrypter.encrypt(CookieValuePrefix.create(name, encrypter.getKey()) + value, false);
}

describe('PreventRequestForgery middleware', () => {
  beforeEach(() => {
    ArraySessionStore.clear();
    PreventRequestForgery.flushState();
  });

  afterEach(() => {
    PreventRequestForgery.flushState();
  });

  describe('origin checks', () => {
    it('lets a same-origin unsafe request through without any token', async () => {
      const harness = build();

      const res = await handle(harness.kernel, 'POST', '/charge', { headers: { 'Sec-Fetch-Site': 'same-origin' } });

      expect(res.status).toBe(200);
      expect(res.body).toBe('charged');
    });

    it.each(['same-site', 'cross-site', 'none', 'unknown'])(
      'still requires a token for Sec-Fetch-Site: %s',
      async (site) => {
        const harness = build();
        const { headers } = await boot(harness);

        expect(
          (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, 'Sec-Fetch-Site': site } })).status
        ).toBe(419);
      }
    );

    it('requires a token when the client sends no Sec-Fetch-Site header at all', async () => {
      const harness = build();
      const { headers } = await boot(harness);

      expect((await handle(harness.kernel, 'POST', '/charge', { headers })).status).toBe(419);
    });

    it('accepts the token for a cross-site request, so browsers keep working', async () => {
      const harness = build();
      const { headers, token } = await boot(harness);

      const res = await handle(harness.kernel, 'POST', '/charge', {
        headers: { ...headers, 'Sec-Fetch-Site': 'cross-site', 'X-CSRF-TOKEN': token },
      });

      expect(res.status).toBe(200);
    });

    it('treats same-site as cross-site until allowSameSite() is enabled', async () => {
      const harness = build();
      const { headers, token } = await boot(harness);
      const sameSite = { headers: { ...headers, 'Sec-Fetch-Site': 'same-site' } };

      expect((await handle(harness.kernel, 'POST', '/charge', sameSite)).status).toBe(419);

      PreventRequestForgery.allowSameSite();
      expect(PreventRequestForgery.sameSiteAllowed).toBe(true);

      const allowed = await handle(harness.kernel, 'POST', '/charge', sameSite);

      expect(allowed.status).toBe(200);
      expect(allowed.body).toBe('charged');

      // A valid token still works while the toggle is on, and cross-site is untouched
      expect(
        (
          await handle(harness.kernel, 'POST', '/charge', {
            headers: { ...headers, 'Sec-Fetch-Site': 'cross-site', 'X-CSRF-TOKEN': token },
          })
        ).status
      ).toBe(200);
      expect(
        (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } }))
          .status
      ).toBe(419);

      PreventRequestForgery.allowSameSite(false);

      expect((await handle(harness.kernel, 'POST', '/charge', sameSite)).status).toBe(419);
    });
  });

  describe('origin-only mode', () => {
    it('rejects an untrusted origin instead of falling back to the token', async () => {
      const harness = build();
      const { headers, token } = await boot(harness);

      PreventRequestForgery.useOriginOnly();

      const rejected = await handle(harness.kernel, 'POST', '/charge', {
        headers: { ...headers, 'Sec-Fetch-Site': 'cross-site', 'X-CSRF-TOKEN': token },
      });

      expect(rejected.status).toBe(403);
      expect(rejected.body).toContain('Origin mismatch');
    });

    it('still accepts same-origin and reading requests, and hands out no XSRF cookie', async () => {
      const harness = build();

      PreventRequestForgery.originOnly = true;
      expect(PreventRequestForgery.originOnly).toBe(true);

      const bootRes = await handle(harness.kernel, 'GET', '/balance');
      const sid = cookieValue(bootRes.cookies, 'orchestr_session')!;

      expect(cookieValue(bootRes.cookies, XSRF_COOKIE_NAME)).toBeUndefined();
      expect(
        (await handle(harness.kernel, 'POST', '/charge', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status
      ).toBe(200);
      expect(
        (await handle(harness.kernel, 'POST', '/charge', { headers: { cookie: `orchestr_session=${sid}` } })).status
      ).toBe(403);
    });

    it('lets excluded URIs and safe methods through, and stops at the token for the rest', async () => {
      const harness = build({}, { except: ['webhooks/stripe'] });

      PreventRequestForgery.useOriginOnly();
      PreventRequestForgery.except('/api/*');

      expect((await handle(harness.kernel, 'POST', '/webhooks/stripe')).status).toBe(200);
      expect((await handle(harness.kernel, 'POST', '/api/ingest')).status).toBe(200);
      expect((await handle(harness.kernel, 'GET', '/balance')).status).toBe(200);
      expect((await handle(harness.kernel, 'POST', '/charge')).status).toBe(403);

      PreventRequestForgery.useOriginOnly(false);

      // Back in token mode the same failure is a 419, not an origin rejection
      expect((await handle(harness.kernel, 'POST', '/charge')).status).toBe(419);
    });

    it('carries the framework status handling as a 403 HttpException', () => {
      const exception = new OriginMismatchException();

      expect(exception).toBeInstanceOf(HttpException);
      expect(exception).toBeInstanceOf(Error);
      expect(exception.name).toBe('OriginMismatchException');
      expect(exception.getStatus()).toBe(403);
      expect(exception.getHeaders()).toEqual({});
      expect(exception.message).toBe('Origin mismatch.');

      const custom = new OriginMismatchException('Blocked.', { 'X-Reason': 'origin' }, 429);

      expect(custom.getStatus()).toBe(429);
      expect(custom.getHeader('X-Reason')).toBe('origin');
    });
  });

  describe('token fallback', () => {
    it('accepts the _token form input, query parameter and JSON body', async () => {
      const harness = build();
      const { headers, token } = await boot(harness);
      const form = { 'content-type': 'application/x-www-form-urlencoded' };

      expect(
        (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, ...form }, body: `_token=${token}` }))
          .status
      ).toBe(200);
      expect((await handle(harness.kernel, 'POST', `/charge?_token=${token}`, { headers })).status).toBe(200);
      expect(
        (
          await handle(harness.kernel, 'POST', '/charge', {
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ _token: token }),
          })
        ).status
      ).toBe(200);
    });

    it('accepts the X-CSRF-TOKEN header', async () => {
      const harness = build();
      const { headers, token } = await boot(harness);

      expect(
        (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, 'X-CSRF-TOKEN': token } })).status
      ).toBe(200);
    });

    it('accepts the X-XSRF-TOKEN header the readable cookie feeds', async () => {
      const harness = build();
      const { headers, token } = await boot(harness);

      expect(
        (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, 'X-XSRF-TOKEN': token } })).status
      ).toBe(200);
    });

    it('opens an encrypted X-XSRF-TOKEN payload and strips the cookie-name prefix', async () => {
      const encrypter = new Encrypter(APP_KEY);
      const harness = build({}, { encrypter });
      const { headers, token } = await boot(harness);

      const sealed = seal(XSRF_COOKIE_NAME, token, encrypter);

      expect(sealed).not.toBe(token);
      expect(
        (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, 'X-XSRF-TOKEN': sealed } })).status
      ).toBe(200);

      // The same token sealed for another cookie name never matches
      expect(
        (
          await handle(harness.kernel, 'POST', '/charge', {
            headers: { ...headers, 'X-XSRF-TOKEN': seal('orchestr_session', token, encrypter) },
          })
        ).status
      ).toBe(419);
    });

    it('rejects a mismatched or absent token with 419', async () => {
      const harness = build();
      const { headers } = await boot(harness);

      expect((await handle(harness.kernel, 'POST', '/charge', { headers })).status).toBe(419);
      expect(
        (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, 'X-CSRF-TOKEN': 'z'.repeat(40) } }))
          .status
      ).toBe(419);
      expect(
        (
          await handle(harness.kernel, 'POST', '/charge', {
            headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
            body: '_token=nope-nope-nope',
          })
        ).status
      ).toBe(419);
    });

    it('survives tokens whose lengths differ from the session token', async () => {
      const harness = build();
      const { headers, token } = await boot(harness);

      expect(token.length).toBeGreaterThan(1);

      for (const candidate of ['a', 'aa', `${token}x`, token.slice(0, -1), '\u{1F984}'.repeat(20)]) {
        // Node's timingSafeEqual() throws on unequal lengths: the middleware answers 419
        expect(
          (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, 'X-CSRF-TOKEN': candidate } }))
            .status
        ).toBe(419);
      }

      expect(
        (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, 'X-CSRF-TOKEN': token } })).status
      ).toBe(200);
    });

    it('does not throw on garbage X-XSRF-TOKEN payloads once an encrypter is in play', async () => {
      const encrypter = new Encrypter(APP_KEY);
      const harness = build({}, { encrypter });
      const { headers } = await boot(harness);

      for (const payload of ['not-a-payload', '%%%', seal(XSRF_COOKIE_NAME, 'wrong-token', encrypter)]) {
        expect(
          (await handle(harness.kernel, 'POST', '/charge', { headers: { ...headers, 'X-XSRF-TOKEN': payload } })).status
        ).toBe(419);
      }
    });
  });

  describe('exemptions', () => {
    it('lets HEAD, GET and OPTIONS through without a token', async () => {
      const harness = build();

      expect((await handle(harness.kernel, 'GET', '/balance')).status).toBe(200);
      expect((await handle(harness.kernel, 'HEAD', '/balance')).status).not.toBe(419);
      expect((await handle(harness.kernel, 'OPTIONS', '/balance')).status).not.toBe(419);
    });

    it('no longer treats TRACE as a reading method', async () => {
      const harness = build();

      expect((await handle(harness.kernel, 'TRACE', '/charge')).status).toBe(419);
    });

    it('guards PUT and DELETE as well as POST', async () => {
      const harness = build();
      const { headers, token } = await boot(harness);

      expect(
        (
          await handle(harness.kernel, 'PUT', '/profile', {
            headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
            body: `_token=${token}`,
          })
        ).status
      ).toBe(200);
      expect((await handle(harness.kernel, 'DELETE', '/account', { headers })).status).toBe(419);
    });

    it('honours the factory except option, the csrf.except config and the static hook', async () => {
      const factory = build({}, { except: ['webhooks/stripe'] });

      expect((await handle(factory.kernel, 'POST', '/webhooks/stripe')).status).toBe(200);
      expect((await handle(factory.kernel, 'POST', '/charge')).status).toBe(419);

      const configured = build({ csrf: { except: ['/api/*', 'webhooks/*'] } });

      expect((await handle(configured.kernel, 'POST', '/api/ingest')).status).toBe(200);
      expect((await handle(configured.kernel, 'POST', '/charge')).status).toBe(419);

      PreventRequestForgery.except(['/never/verify', 'other/*']);
      expect(PreventRequestForgery.getExcludedPaths()).toEqual(['/never/verify', 'other/*']);

      const hooked = build();
      hooked.router.post('/never/verify', () => 'verified');

      expect((await handle(hooked.kernel, 'POST', '/never/verify')).status).toBe(200);
      expect((await handle(hooked.kernel, 'POST', '/charge')).status).toBe(419);
    });
  });

  describe('the readable XSRF cookie', () => {
    it('is written with the session cookie attributes minus HttpOnly', async () => {
      const harness = build({}, { session: { path: '/app', domain: 'example.test', same_site: 'Lax', lifetime: 30 } });

      const res = await handle(harness.kernel, 'GET', '/balance');
      const header = cookieHeader(res.cookies, XSRF_COOKIE_NAME)!;

      expect(header).toContain('Path=/app');
      expect(header).toContain('Domain=example.test');
      expect(header).toContain('SameSite=Lax');
      expect(header).toContain('Max-Age=1800');
      expect(header).not.toContain('HttpOnly');
      expect(cookieValue(res.cookies, XSRF_COOKIE_NAME)).toBe(harness.manager.current()!.token());
    });

    it('carries the regenerated token when the route rotates the session', async () => {
      const harness = build();

      harness.router.post('/login', (req: any) => {
        req.session().regenerate();

        return { token: req.session().token() };
      });

      const { headers, token } = await boot(harness);
      const login = await handle(harness.kernel, 'POST', '/login', {
        headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
        body: `_token=${token}`,
      });

      const refreshed = cookieValue(login.cookies, XSRF_COOKIE_NAME)!;

      expect(login.status).toBe(200);
      expect(refreshed).not.toBe(token);
      expect(JSON.parse(login.body).token).toBe(refreshed);
    });

    it('respects addCookie: false and a custom cookie name', async () => {
      const silent = build({}, { addCookie: false });

      expect(cookieValue((await handle(silent.kernel, 'GET', '/balance')).cookies, XSRF_COOKIE_NAME)).toBeUndefined();

      const renamed = build({}, { cookieName: 'CSRF-TOKEN' });
      const res = await handle(renamed.kernel, 'GET', '/balance');
      const sid = cookieValue(res.cookies, 'orchestr_session')!;
      const token = cookieValue(res.cookies, 'CSRF-TOKEN')!;

      expect(cookieValue(res.cookies, XSRF_COOKIE_NAME)).toBeUndefined();
      expect(
        (
          await handle(renamed.kernel, 'POST', '/charge', {
            headers: { cookie: `orchestr_session=${sid}`, 'X-XSRF-TOKEN': token },
          })
        ).status
      ).toBe(200);
    });

    it('round-trips through the encrypted-cookie boundary', async () => {
      const { app, router, kernel } = createApp();
      const encrypter = new Encrypter(APP_KEY);
      const manager = new SessionManager({ driver: 'array' });

      app.instance('session', manager);
      app.instance('encrypter', encrypter);
      kernel.use([
        makeEncryptCookies(new EncryptCookies(encrypter)),
        makeStartSession(manager),
        makePreventRequestForgery({ manager: () => manager }),
      ]);

      router.get('/open', (req: any) => {
        req.session().put('greeting', 'hello');

        return 'opened';
      });
      router.post('/use', (req: any) => JSON.stringify({ greeting: req.session().get('greeting') ?? null }));

      const opened = await handle(kernel, 'GET', '/open');
      const sessionPayload = cookieValue(opened.cookies, 'orchestr_session')!;
      const xsrfPayload = cookieValue(opened.cookies, XSRF_COOKIE_NAME)!;
      const token = manager.current()!.token();

      // Every response cookie - the readable XSRF one included - crosses the
      // boundary sealed, and stays readable to scripts (no HttpOnly)
      expect(xsrfPayload).not.toBe(token);
      expect(cookieHeader(opened.cookies, XSRF_COOKIE_NAME)).not.toContain('HttpOnly');
      expect(
        CookieValuePrefix.validate(
          XSRF_COOKIE_NAME,
          encrypter.decrypt<string>(xsrfPayload, false),
          encrypter.getAllKeys()
        )
      ).toBe(token);

      // The SPA echoes the sealed cookie back through the header, and the
      // middleware opens it and strips the name prefix before comparing
      const used = await handle(kernel, 'POST', '/use', {
        headers: { cookie: `orchestr_session=${encodeURIComponent(sessionPayload)}`, 'X-XSRF-TOKEN': xsrfPayload },
      });

      expect(used.status).toBe(200);
      expect(JSON.parse(used.body)).toEqual({ greeting: 'hello' });

      // A sealed payload the app cannot open is a mismatch, never a 500
      expect(
        (
          await handle(kernel, 'POST', '/use', {
            headers: {
              cookie: `orchestr_session=${encodeURIComponent(sessionPayload)}`,
              'X-XSRF-TOKEN': 'not-a-payload',
            },
          })
        ).status
      ).toBe(419);
    });
  });

  describe('state, seams and aliases', () => {
    it('flushState() resets exclusions and both toggles', async () => {
      const harness = build();

      PreventRequestForgery.except('charge');
      PreventRequestForgery.allowSameSite();
      PreventRequestForgery.useOriginOnly();

      expect((await handle(harness.kernel, 'POST', '/charge')).status).toBe(200);
      expect(
        (await handle(harness.kernel, 'POST', '/transfer', { headers: { 'Sec-Fetch-Site': 'same-site' } })).status
      ).toBe(200);

      PreventRequestForgery.flushState();

      expect(PreventRequestForgery.getExcludedPaths()).toEqual([]);
      expect(PreventRequestForgery.sameSiteAllowed).toBe(false);
      expect(PreventRequestForgery.originOnly).toBe(false);

      expect((await handle(harness.kernel, 'POST', '/charge')).status).toBe(419);
      expect(
        (await handle(harness.kernel, 'POST', '/transfer', { headers: { 'Sec-Fetch-Site': 'same-site' } })).status
      ).toBe(419);
    });

    it('hands out a copy of the exclusions so callers cannot mutate the middleware state', () => {
      PreventRequestForgery.except(['keep']);
      PreventRequestForgery.getExcludedPaths().push('injected');

      expect(PreventRequestForgery.getExcludedPaths()).toEqual(['keep']);
    });

    it('skips verification while the application runs unit tests', async () => {
      const harness = build();
      const previous = Env.get('APP_ENV');

      harness.app.setRunningInConsole(true);
      Env.set('APP_ENV', 'testing');

      try {
        expect((await handle(harness.kernel, 'POST', '/charge')).status).toBe(200);
      } finally {
        if (previous === undefined) {
          Env.forget('APP_ENV');
        } else {
          Env.set('APP_ENV', String(previous));
        }
      }

      // ...and only while the environment says so
      const guarded = build();

      guarded.app.setRunningInConsole(true);

      expect((await handle(guarded.kernel, 'POST', '/charge')).status).toBe(419);
    });

    it('honours an explicit runningUnitTests seam', async () => {
      const { app, router, kernel } = createApp();
      const manager = new SessionManager({ driver: 'array' });

      app.instance('session', manager);
      kernel.use([
        makeStartSession(manager),
        makePreventRequestForgery({ manager: () => manager, runningUnitTests: () => true }),
      ]);
      router.post('/second', () => 'ok');

      expect((await handle(kernel, 'POST', '/second')).status).toBe(200);
    });

    it('mirrors the cookie-encryption serialisation flag for the XSRF payload', () => {
      expect(PreventRequestForgery.serialized()).toBe(EncryptCookies.serialized(XSRF_COOKIE_NAME));

      EncryptCookies.serialize(true);

      try {
        expect(PreventRequestForgery.serialized()).toBe(true);
      } finally {
        EncryptCookies.flushState();
      }
    });

    it('works without a session on the request - reading and origin pass, unsafe fails', async () => {
      const { app, router, kernel } = createApp();

      kernel.use(makePreventRequestForgery({ app: () => app }));
      router.get('/plain', () => 'ok');
      router.post('/plain', () => 'written');

      expect((await handle(kernel, 'GET', '/plain')).status).toBe(200);
      expect((await handle(kernel, 'POST', '/plain', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(
        200
      );

      const rejected = await handle(kernel, 'POST', '/plain');

      expect(rejected.status).toBe(419);
      expect(cookieValue(rejected.cookies, XSRF_COOKIE_NAME)).toBeUndefined();
    });

    it('keeps VerifyCsrfToken and ValidateCsrfToken working as aliases', async () => {
      expect(VerifyCsrfToken).toBe(PreventRequestForgeryMiddleware);
      expect(ValidateCsrfToken).toBe(PreventRequestForgeryMiddleware);

      const legacy = build({}, { middleware: 'compat' });
      const { headers, token } = await boot(legacy);

      expect((await handle(legacy.kernel, 'POST', '/charge', { headers })).status).toBe(419);
      expect(
        (await handle(legacy.kernel, 'POST', '/charge', { headers: { ...headers, 'X-CSRF-TOKEN': token } })).status
      ).toBe(200);
      // ...and the alias carries the origin behaviour too
      expect(
        (await handle(legacy.kernel, 'POST', '/charge', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status
      ).toBe(200);

      const aliased = build({}, { middleware: 'default' });
      const booted = await boot(aliased);

      expect(
        (
          await handle(aliased.kernel, 'POST', '/charge', {
            headers: { ...booted.headers, 'X-CSRF-TOKEN': booted.token },
          })
        ).status
      ).toBe(200);
      expect((await handle(aliased.kernel, 'POST', '/charge', { headers: booted.headers })).status).toBe(419);
    });

    it('keeps the token-mismatch behaviour for missing and wrong tokens', async () => {
      const harness = build();
      const { headers } = await boot(harness);

      const res = await handle(harness.kernel, 'POST', '/charge', { headers });

      expect(res.status).toBe(419);
      expect(res.body).toContain('CSRF token mismatch');
      expect(new TokenMismatchException().getStatus()).toBe(419);
    });
  });
});
