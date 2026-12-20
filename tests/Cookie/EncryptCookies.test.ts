/**
 * EncryptCookies - the encrypted, name-authenticated cookie boundary
 *
 * Outgoing cookies are sealed with the application key and authenticated by
 * a prefix derived from their own name; incoming payloads are opened into the
 * request bag before downstream middleware and routes read them. Tampered,
 * foreign-key, wrong-name and never-encrypted cookies read as absent - no
 * 500, no plaintext fallback - while excluded cookies pass through
 * byte-for-byte, a key rotation keeps old payloads openable, and apps that
 * never registered an encrypter keep their plaintext.
 */

import { captureResponse, cookieHeader, cookieValue, createRawRequest, handle } from '@tests/Session/support';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CookieJar } from '@/Cookie/CookieJar';
import { Cookie } from '@/Cookie/Cookie';
import { CookieJar as CookieJarClass } from '@/Cookie/CookieJar';
import { CookieServiceProvider } from '@/Cookie/CookieServiceProvider';
import { CookieValuePrefix } from '@/Cookie/CookieValuePrefix';
import {
  AddQueuedCookiesToResponse,
  makeAddQueuedCookiesToResponse,
} from '@/Cookie/Middleware/AddQueuedCookiesToResponse';
import { EncryptCookies, EncryptCookiesMiddleware, makeEncryptCookies } from '@/Cookie/Middleware/EncryptCookies';
import { DecryptException } from '@/Encryption/DecryptException';
import { Encrypter } from '@/Encryption/Encrypter';
import { EncryptionServiceProvider } from '@/Encryption/EncryptionServiceProvider';
import { Application } from '@/Foundation/Application';
import { Config } from '@/Foundation/Config/Config';
import { Kernel } from '@/Foundation/Http/Kernel';
import {
  MAINTENANCE_COOKIE,
  PreventRequestsDuringMaintenance,
} from '@/Foundation/Http/Middleware/PreventRequestsDuringMaintenance';
import { Request } from '@/Routing/Request';
import { Response } from '@/Routing/Response';
import { Router } from '@/Routing/Router';
import { makeStartSession } from '@/Session/Middleware/StartSession';
import { makeVerifyCsrfToken, XSRF_COOKIE_NAME } from '@/Session/Middleware/VerifyCsrfToken';
import { SessionManager } from '@/Session/SessionManager';
import { ArraySessionStore } from '@/Session/Stores/ArraySessionStore';
import { Facade } from '@/Support/Facade';

const CURRENT_KEY = 'base64:' + Buffer.alloc(32, 7).toString('base64');
const OLD_KEY = 'base64:' + Buffer.alloc(32, 3).toString('base64');
const FOREIGN_KEY = 'base64:' + Buffer.alloc(32, 11).toString('base64');

/**
 * Seal a value the way the middleware would - name prefix first - standing
 * in for the cookie an earlier request (or an earlier key) handed out
 */
function seal(name: string, value: string, crypt: Encrypter): string {
  return crypt.encrypt(CookieValuePrefix.create(name, crypt.getKey()) + value, false);
}

/**
 * Open a payload back to its value, failing to null when it was not sealed
 * for this name under these keys
 */
function open(payload: string, name: string, crypt: Encrypter): string | null {
  const plaintext = crypt.decrypt<string>(payload, EncryptCookies.serialized(name));

  return CookieValuePrefix.validate(name, plaintext, crypt.getAllKeys());
}

/**
 * Flip a byte inside a sealed payload's authentication tag
 */
function tamper(payload: string): string {
  const doc = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  const tag = Buffer.from(doc.tag, 'base64');

  tag[0] ^= 0xff;

  return Buffer.from(JSON.stringify({ ...doc, tag: tag.toString('base64') })).toString('base64');
}

/**
 * A header value safe to carry a sealed payload on the way back in
 */
function carry(name: string, payload: string): string {
  return `${name}=${encodeURIComponent(payload)}`;
}

interface Unit {
  req: Request;
  crypt: Encrypter;
  jar: CookieJar;
  responseCookies: string[];
}

/**
 * Drive EncryptCookies (plus the queued-cookie drain) over one Request and
 * Response pair with an explicit instance - the unit-level seam
 */
async function runUnit(
  incoming: string | undefined,
  options: {
    instance?: EncryptCookies;
    crypt?: Encrypter;
    inside?: (req: Request, res: Response, jar: CookieJar) => void;
  } = {}
): Promise<Unit> {
  const crypt = options.crypt ?? new Encrypter(CURRENT_KEY);
  const jar = new CookieJarClass();
  const middleware = makeEncryptCookies(options.instance ?? new EncryptCookies(crypt));
  const req = new Request(createRawRequest('GET', '/', { headers: incoming ? { cookie: incoming } : {} }));
  const captured = captureResponse();
  const res = new Response(captured.raw);

  await middleware(req, res, async () => {
    await makeAddQueuedCookiesToResponse(() => jar)(req, res, async () => {
      options.inside?.(req, res, jar);
    });
  });

  res.send('done');

  return { req, crypt, jar, responseCookies: captured.cookies };
}

interface Harness {
  app: Application;
  router: Router;
  kernel: Kernel;
  jar: CookieJar;
  encrypter: Encrypter;
  request(
    method: string,
    url: string,
    headers?: Record<string, string>
  ): Promise<{ status: number; body: string; cookies: string[] }>;
}

const tempDirs: string[] = [];

/**
 * Boot config + encryption + cookies the way a web application does; the
 * CookieServiceProvider installs EncryptCookies and the queue drain on the
 * Kernel's global stack
 */
async function cookieApp(config: Record<string, any> = {}): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), 'orchestr-encrypt-cookies-'));
  tempDirs.push(base);

  const app = new Application(base);
  app.instance('config', new Config({ ...config, app: { key: CURRENT_KEY, ...(config.app ?? {}) } }));

  app.register(EncryptionServiceProvider);
  app.register(CookieServiceProvider);

  const router = new Router(app);
  app.singleton('router', () => router);

  const kernel = new Kernel(app);
  app.instance('kernel', kernel);

  await app.boot();

  Facade.setFacadeApplication(app);
  Facade.clearResolvedInstances();

  const jar = app.make<CookieJar>('cookie');
  const encrypter = app.make<Encrypter>('encrypter');

  async function request(method: string, url: string, headers: Record<string, string> = {}) {
    const captured = await handle(kernel, method, url, { headers });

    return { status: captured.status, body: captured.body, cookies: captured.cookies };
  }

  return { app, router, kernel, jar, encrypter, request };
}

/**
 * The same application shape with no encryption provider - the control group
 * that proves the installed middleware is a pass-through without a key
 */
async function unencryptedApp(): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), 'orchestr-plain-cookies-'));
  tempDirs.push(base);

  const app = new Application(base);
  app.instance('config', new Config({ app: { key: CURRENT_KEY } }));

  app.register(CookieServiceProvider);

  const router = new Router(app);
  app.singleton('router', () => router);

  const kernel = new Kernel(app);
  app.instance('kernel', kernel);

  await app.boot();

  const jar = app.make<CookieJar>('cookie');

  async function request(method: string, url: string, headers: Record<string, string> = {}) {
    const captured = await handle(kernel, method, url, { headers });

    return { status: captured.status, body: captured.body, cookies: captured.cookies };
  }

  return { app, router, kernel, jar, encrypter: new Encrypter(CURRENT_KEY), request };
}

describe('EncryptCookies middleware', () => {
  beforeEach(() => {
    ArraySessionStore.clear();
  });

  afterEach(() => {
    EncryptCookies.flushState();
    Facade.clearResolvedInstances();
  });

  afterAll(() => {
    for (const directory of tempDirs) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('encrypts on the way out and decrypts back on the next request (AC)', async () => {
    const outbound = await runUnit(undefined, {
      inside: (_req, res, jar) => {
        res.cookie('theme', 'dark');
        jar.queue('flavour', 'sweet', 60);
      },
    });

    expect(cookieValue(outbound.responseCookies, 'theme')).not.toBe('dark');

    const incoming = await runUnit(
      [
        carry('theme', cookieValue(outbound.responseCookies, 'theme')!),
        carry('flavour', cookieValue(outbound.responseCookies, 'flavour')!),
      ].join('; ')
    );

    expect(incoming.req.cookie('theme')).toBe('dark');
    expect(incoming.req.cookie('flavour')).toBe('sweet');
  });

  it('encrypts direct and queued cookies exactly once, keeping every attribute (AC)', async () => {
    const run = await runUnit(undefined, {
      inside: (_req, res, jar) => {
        res.cookie('direct', 'shared', {
          maxAge: 3600,
          path: '/app',
          domain: 'orchestr.test',
          httpOnly: true,
          secure: true,
          sameSite: 'Strict',
          expires: new Date(Date.now() + 3600 * 1000),
        });

        jar.queue('queued', 'shared', 60, '/api', null, true, true, false, 'Lax');
      },
    });

    expect(run.responseCookies).toHaveLength(2);

    const direct = cookieHeader(run.responseCookies, 'direct')!;
    const queued = cookieHeader(run.responseCookies, 'queued')!;

    expect(direct).not.toContain('shared;');
    expect(direct.split(';')[0]).not.toBe('direct=shared');

    for (const attribute of [
      'Max-Age=3600',
      'Expires=',
      'Path=/app',
      'Domain=orchestr.test',
      'Secure',
      'HttpOnly',
      'SameSite=Strict',
    ]) {
      expect(direct).toContain(attribute);
    }

    expect(queued).toContain('Max-Age=3600');
    expect(queued).toContain('Path=/api');
    expect(queued).toContain('Secure');
    expect(queued).toContain('SameSite=Lax');

    // One unwrap yields the prefixed plaintext: a double encryption would
    // leave a nested payload here instead
    expect(run.crypt.decrypt<string>(cookieValue(run.responseCookies, 'direct')!, false)).toBe(
      CookieValuePrefix.create('direct', run.crypt.getKey()) + 'shared'
    );
    expect(open(cookieValue(run.responseCookies, 'queued')!, 'queued', run.crypt)).toBe('shared');
  });

  it('leaves disabled cookies byte-for-byte alone in both directions (AC)', async () => {
    const instance = new EncryptCookies(new Encrypter(CURRENT_KEY));
    instance.disableFor('legacy');

    const run = await runUnit('legacy=plain|value', {
      instance,
      inside: (_req, res) => {
        res.cookie(new Cookie('legacy', 'still-plain', { path: '/admin', httpOnly: true }));
        res.cookie('guarded', 'encrypt-me');
      },
    });

    expect(run.req.cookie('legacy')).toBe('plain|value');
    expect(cookieHeader(run.responseCookies, 'legacy')).toBe('legacy=still-plain; Path=/admin; HttpOnly');
    expect(cookieValue(run.responseCookies, 'guarded')).not.toBe('encrypt-me');
  });

  it('honours the static except list across every instance (AC)', async () => {
    EncryptCookies.except(['analytics', 'privacy']);

    const run = await runUnit('analytics=untouched', {
      inside: (_req, res) => {
        res.cookie('analytics', 'keep me');
        res.cookie('tracked', 'hide me');
      },
    });

    expect(run.req.cookie('analytics')).toBe('untouched');
    expect(cookieValue(run.responseCookies, 'analytics')).toBe('keep me');
    expect(cookieValue(run.responseCookies, 'tracked')).not.toBe('hide me');

    // A freshly built instance sees the same exclusions
    expect(new EncryptCookies(new Encrypter(CURRENT_KEY)).isDisabled('privacy')).toBe(true);
  });

  it('rejects tampered, foreign-key, wrong-name, plaintext and malformed payloads as absent (AC)', async () => {
    const crypt = new Encrypter(CURRENT_KEY);
    const foreign = new Encrypter(FOREIGN_KEY);

    const incoming = [
      carry('good', seal('good', 'ok', crypt)),
      carry('tampered', tamper(seal('tampered', 'secret', crypt))),
      carry('legacy', seal('legacy', 'value', foreign)),
      carry('swapped', seal('theme', 'stolen', crypt)),
      'plain=never-encrypted',
      'blank=',
    ].join('; ');

    const run = await runUnit(incoming);

    expect(run.req.cookie('good')).toBe('ok');
    expect(run.req.cookies().tampered).toBeNull();
    expect(run.req.cookies().legacy).toBeNull();
    expect(run.req.cookies().swapped).toBeNull();
    expect(run.req.cookies().plain).toBeNull();
    expect(run.req.cookies().blank).toBeNull();

    // Rejected cookies read as absent, not as ciphertext or plaintext
    expect(run.req.cookie('tampered', 'absent')).toBe('absent');
    expect(run.req.cookie('swapped', 'absent')).toBe('absent');
  });

  it('keeps raw cookies raw on the wire and round-trips their payloads', async () => {
    const outbound = await runUnit(undefined, {
      inside: (_req, _res, jar) => {
        jar.queue('raw', 'plain|value', 0, '/', null, null, true, true);
      },
    });

    const payload = cookieValue(outbound.responseCookies, 'raw')!;

    expect(cookieHeader(outbound.responseCookies, 'raw')).toContain(payload);
    expect(payload).toMatch(/^[A-Za-z0-9+/=]+$/);

    const inbound = await runUnit(carry('raw', payload));

    expect(inbound.req.cookie('raw')).toBe('plain|value');
  });

  it('round-trips through the serialisation layer when EncryptCookies.serialize is on', async () => {
    EncryptCookies.serialize(true);

    const crypt = new Encrypter(CURRENT_KEY);
    const payload = crypt.encrypt(CookieValuePrefix.create('s', crypt.getKey()) + 'structured', true);

    const run = await runUnit(carry('s', payload), {
      crypt,
      inside: (_req, res) => {
        res.cookie('s', 'structured');
      },
    });

    expect(run.req.cookie('s')).toBe('structured');
    expect(crypt.decrypt<string>(cookieValue(run.responseCookies, 's')!, true)).toBe(
      CookieValuePrefix.create('s', crypt.getKey()) + 'structured'
    );
  });

  it('decrypts array-style cookies member by member, validating each name', async () => {
    const crypt = new Encrypter(CURRENT_KEY);
    const req = new Request(createRawRequest('GET', '/'));
    const captured = captureResponse();

    req.setCookie('prefs', {
      theme: seal('prefs[theme]', 'dark', crypt),
      nested: { hue: seal('prefs[nested][hue]', 'red', crypt) },
      count: 5,
    });

    await makeEncryptCookies(new EncryptCookies(crypt))(req, new Response(captured.raw), async () => undefined);

    expect(req.cookie('prefs')).toEqual({ theme: 'dark', nested: { hue: 'red' } });
  });

  it('decrypts previous-key payloads while sealing new cookies with the current key (AC)', async () => {
    const crypt = new Encrypter(CURRENT_KEY);
    crypt.setPreviousKeys([OLD_KEY]);

    const old = new Encrypter(OLD_KEY);
    const run = await runUnit(carry('legacy', seal('legacy', 'carried-over', old)), {
      crypt,
      inside: (_req, _res, jar) => {
        jar.queue('fresh', 'new-value', 60);
      },
    });

    expect(run.req.cookie('legacy')).toBe('carried-over');

    const fresh = cookieValue(run.responseCookies, 'fresh')!;

    // The new payload opens only under the current key
    expect(crypt.decrypt<string>(fresh, false)).toBe(CookieValuePrefix.create('fresh', crypt.getKey()) + 'new-value');
    expect(() => old.decrypt(fresh, false)).toThrow(DecryptException);
  });

  it('keeps each request cookie bag apart (AC)', async () => {
    const dark = seal('theme', 'dark', new Encrypter(CURRENT_KEY));
    const light = seal('theme', 'light', new Encrypter(CURRENT_KEY));

    const [first, second] = await Promise.all([runUnit(carry('theme', dark)), runUnit(carry('theme', light))]);

    expect(first.req.cookie('theme')).toBe('dark');
    expect(second.req.cookie('theme')).toBe('light');

    // A request that never ran through the middleware still carries its
    // raw payloads, and handing out the bag cannot corrupt it
    const untouched = new Request(createRawRequest('GET', '/', { headers: { cookie: carry('theme', dark) } }));

    expect(untouched.cookies().theme).toBe(decodeURIComponent(dark));

    const copy = untouched.cookies();
    copy.theme = 'mutated';

    expect(untouched.cookie('theme')).toBe(decodeURIComponent(dark));

    untouched.setCookie('theme', null);

    expect(untouched.cookie('theme', 'absent')).toBe('absent');
  });

  it('passes requests straight through while no encrypter is configured', async () => {
    const { app, router, request, jar } = await unencryptedApp();

    router.get('/set', (_req: Request, res: Response) => {
      jar.queue('theme', 'dark', 60);

      return res.send('ok');
    });
    router.get('/read', (req: Request) => req.cookie('theme') ?? 'absent');

    const first = await request('GET', '/set');

    expect(cookieValue(first.cookies, 'theme')).toBe('dark');

    const second = await request('GET', '/read', { cookie: 'theme=plain-value' });

    expect(second.status).toBe(200);
    expect(second.body).toBe('plain-value');
    expect(app.bound('cookie.encrypt')).toBe(true);
  });
});

describe('EncryptCookies through the Kernel stack', () => {
  afterEach(() => {
    EncryptCookies.flushState();
    Facade.clearResolvedInstances();
  });

  afterAll(() => {
    for (const directory of tempDirs) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('installs the boundary outermost, once, beside the queue drain', async () => {
    const { app, kernel } = await cookieApp();

    const stack = kernel.getMiddleware();

    expect(stack.indexOf(EncryptCookiesMiddleware)).toBe(0);
    expect(stack.indexOf(EncryptCookiesMiddleware)).toBeLessThan(stack.indexOf(AddQueuedCookiesToResponse));

    app.register(CookieServiceProvider);

    expect(kernel.getMiddleware().filter((entry) => entry === EncryptCookiesMiddleware)).toHaveLength(1);
    expect(kernel.getMiddleware().filter((entry) => entry === AddQueuedCookiesToResponse)).toHaveLength(1);
  });

  it('reads exclusions registered on the container-bound instance (AC)', async () => {
    const { app, router, request } = await cookieApp();

    app.make<EncryptCookies>('cookie.encrypt').disableFor('preview');
    router.get('/echo', (req: Request) => req.cookie('preview') ?? 'absent');

    const response = await request('GET', '/echo', { cookie: 'preview=plaintext' });

    expect(response.body).toBe('plaintext');
  });

  it('encrypts queued and direct cookies, and decrypts them for the next request (AC)', async () => {
    const { router, request, jar, encrypter } = await cookieApp();

    router.get('/set', (_req: Request, res: Response) => {
      jar.queue('theme', 'dark', 60);
      res.cookie('direct', 'inline', { maxAge: 120, path: '/' });

      return res.send('ok');
    });
    router.get('/read', (req: Request) =>
      JSON.stringify({ theme: req.cookie('theme') ?? null, direct: req.cookie('direct') ?? null })
    );

    const first = await request('GET', '/set');

    expect(cookieValue(first.cookies, 'theme')).not.toBe('dark');
    expect(cookieValue(first.cookies, 'direct')).not.toBe('inline');
    expect(cookieHeader(first.cookies, 'theme')).toContain('Max-Age=3600');
    expect(cookieHeader(first.cookies, 'direct')).toContain('Max-Age=120');

    const second = await request('GET', '/read', {
      cookie: [
        carry('theme', cookieValue(first.cookies, 'theme')!),
        carry('direct', cookieValue(first.cookies, 'direct')!),
      ].join('; '),
    });

    expect(second.status).toBe(200);
    expect(JSON.parse(second.body)).toEqual({ theme: 'dark', direct: 'inline' });
    expect(open(cookieValue(first.cookies, 'theme')!, 'theme', encrypter)).toBe('dark');
  });

  it('answers 200 with absent cookies for garbage traffic instead of leaking or 500ing (AC)', async () => {
    const { router, request } = await cookieApp();

    router.get('/read', (req: Request) => req.cookie('theme') ?? 'absent');

    const response = await request('GET', '/read', { cookie: 'theme=definitely-not-a-payload' });

    expect(response.status).toBe(200);
    expect(response.body).toBe('absent');
  });

  it('decrypts old cookies through app.previous_keys while new ones use the current key (AC)', async () => {
    const old = new Encrypter(OLD_KEY);
    const { router, request, encrypter } = await cookieApp({ app: { previous_keys: [OLD_KEY] } });

    router.get('/read', (req: Request) => req.cookie('legacy') ?? 'absent');
    router.get('/issue', (_req: Request, res: Response) => {
      res.cookie('fresh', 'new-value');

      return res.send('ok');
    });

    const carried = await request('GET', '/read', { cookie: carry('legacy', seal('legacy', 'carried-over', old)) });

    expect(carried.body).toBe('carried-over');

    const issued = await request('GET', '/issue');
    const payload = cookieValue(issued.cookies, 'fresh')!;

    expect(encrypter.decrypt<string>(payload, false)).toBe(
      CookieValuePrefix.create('fresh', encrypter.getKey()) + 'new-value'
    );
    expect(() => old.decrypt(payload, false)).toThrow(DecryptException);
  });

  it('keeps session and CSRF cookies working without ever exposing them (AC)', async () => {
    const { app, router, kernel, request, encrypter } = await cookieApp();
    const manager = new SessionManager({ driver: 'array' });

    app.instance('session', manager);
    kernel.use(makeStartSession(manager));
    kernel.use(makeVerifyCsrfToken());

    router.get('/open', (req: Request) => {
      req.session().put('greeting', 'hello');

      return 'opened';
    });
    router.post('/use', (req: Request) => JSON.stringify({ greeting: req.session().get('greeting') ?? null }));

    const opened = await request('GET', '/open');
    const sessionPayload = cookieValue(opened.cookies, 'orchestr_session')!;
    const xsrfPayload = cookieValue(opened.cookies, XSRF_COOKIE_NAME)!;
    const sid = manager.current()!.getId();
    const token = manager.current()!.token();

    expect(sessionPayload).not.toBe(sid);
    expect(open(sessionPayload, 'orchestr_session', encrypter)).toBe(sid);
    expect(xsrfPayload).not.toBe(token);
    expect(open(xsrfPayload, XSRF_COOKIE_NAME, encrypter)).toBe(token);
    expect(cookieHeader(opened.cookies, XSRF_COOKIE_NAME)).not.toContain('HttpOnly');

    // The browser echoes the (encrypted) XSRF cookie back through the header
    const used = await request('POST', '/use', {
      cookie: `${carry('orchestr_session', sessionPayload)}; ${carry(XSRF_COOKIE_NAME, xsrfPayload)}`,
      'X-XSRF-TOKEN': xsrfPayload,
    });

    expect(used.status).toBe(200);
    expect(JSON.parse(used.body)).toEqual({ greeting: 'hello' });

    // A forged header fails the comparison (419) rather than throwing
    const forged = await request('POST', '/use', {
      cookie: carry('orchestr_session', sessionPayload),
      'X-XSRF-TOKEN': 'not-a-payload',
    });

    expect(forged.status).toBe(419);
  });

  it('carries the remember-me recaller across the boundary (AC)', async () => {
    const { router, request, jar } = await cookieApp();

    router.get('/login', (_req: Request, res: Response) => {
      jar.queue('remember_web_recaller', '42|token-value', 60 * 24 * 365);

      return res.send('logged in');
    });
    router.get('/resume', (req: Request) => {
      const raw = req.cookie('remember_web_recaller');

      return JSON.stringify(raw ? raw.split('|') : null);
    });

    const issued = await request('GET', '/login');

    expect(cookieValue(issued.cookies, 'remember_web_recaller')).not.toContain('42|token-value');

    const resumed = await request('GET', '/resume', {
      cookie: carry('remember_web_recaller', cookieValue(issued.cookies, 'remember_web_recaller')!),
    });

    expect(resumed.status).toBe(200);
    expect(JSON.parse(resumed.body)).toEqual(['42', 'token-value']);
  });

  it('encrypts the maintenance-mode bypass cookie and still honours it (AC)', async () => {
    const { app, router, kernel, request, encrypter } = await cookieApp();

    kernel.use(PreventRequestsDuringMaintenance);
    app.maintenanceMode().activate({ secret: 'stay-out' });

    router.get('/open', (_req: Request, res: Response) => res.send('online'));

    const unlocked = await request('GET', '/open?secret=stay-out');
    const payload = cookieValue(unlocked.cookies, MAINTENANCE_COOKIE)!;

    expect(unlocked.status).toBe(200);
    expect(payload).not.toBe('stay-out');
    expect(open(payload, MAINTENANCE_COOKIE, encrypter)).toBe('stay-out');

    const riding = await request('GET', '/open', { cookie: carry(MAINTENANCE_COOKIE, payload) });

    expect(riding.status).toBe(200);
    expect(riding.body).toBe('online');

    const blocked = await request('GET', '/open');

    expect(blocked.status).toBe(503);
  });

  it('resets global state deterministically through flushState (AC)', async () => {
    EncryptCookies.except(['legacy']);
    EncryptCookies.serialize(true);

    expect(EncryptCookies.serialized('legacy')).toBe(true);
    expect(new EncryptCookies(new Encrypter(CURRENT_KEY)).isDisabled('legacy')).toBe(true);

    EncryptCookies.flushState();

    expect(EncryptCookies.serialized('legacy')).toBe(false);
    expect(new EncryptCookies(new Encrypter(CURRENT_KEY)).isDisabled('legacy')).toBe(false);

    // And the middleware then encrypts every cookie again
    const crypt = new Encrypter(CURRENT_KEY);
    const run = await runUnit(carry('legacy', seal('legacy', 'value', crypt)), { crypt });

    expect(run.req.cookie('legacy')).toBe('value');
  });
});

describe('Request cookie bag', () => {
  it('parses once, hands out copies, and shows middleware writes to every reader', () => {
    const req = new Request(
      createRawRequest('GET', '/', { headers: { cookie: 'a=1; b=2; user%20pref=a%20b; blank=' } })
    );

    expect(req.cookies()).toEqual({ a: '1', b: '2', 'user pref': 'a b', blank: '' });

    const snapshot = req.cookies();
    snapshot.a = 'tampered';

    expect(req.cookie('a')).toBe('1');

    req.setCookie('a', null);
    req.setCookie('fresh', 'added');

    expect(req.cookies().a).toBeNull();
    expect(req.cookie('a', 'default')).toBe('default');
    expect(req.cookie('fresh')).toBe('added');
  });
});
