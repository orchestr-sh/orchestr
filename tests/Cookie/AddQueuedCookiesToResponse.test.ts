/**
 * AddQueuedCookiesToResponse - the queued cookie jar reaching a response
 *
 * Full Kernel round trips: a route (or a guard, or another middleware) parks
 * a cookie in the jar and the middleware writes it onto the response as its
 * headers flush, alongside the cookies set directly on the response. Nothing
 * is duplicated, nothing is dropped, and no cookie survives into the next
 * request.
 */

import { captureResponse, cookieHeader, cookieValue, createRawRequest, handle } from '@tests/Session/support';
import { afterEach, describe, expect, it } from 'vitest';
import type { CookieQueueingFactory } from '@/Cookie/Contracts/QueueingFactory';
import type { Middleware } from '@/Routing/Pipeline';
import { Cookie as CookieValue } from '@/Cookie/Cookie';
import { CookieJar } from '@/Cookie/CookieJar';
import { CookieServiceProvider } from '@/Cookie/CookieServiceProvider';
import {
  AddQueuedCookiesToResponse,
  makeAddQueuedCookiesToResponse,
} from '@/Cookie/Middleware/AddQueuedCookiesToResponse';
import { Cookie as CookieFacade } from '@/Facades/Cookie';
import { Application } from '@/Foundation/Application';
import { Config } from '@/Foundation/Config/Config';
import { Kernel } from '@/Foundation/Http/Kernel';
import { Request } from '@/Routing/Request';
import { Response } from '@/Routing/Response';
import { Router } from '@/Routing/Router';
import { Facade } from '@/Support/Facade';
import { cookie } from '@/Support/helpers';
import { freezeTime, travelBack, travelTo } from '@/Testing/Clock';

interface Harness {
  app: Application;
  router: Router;
  kernel: Kernel;
  jar: CookieJar;
  request(method: string, url: string, headers?: Record<string, string>): Promise<{ body: string; cookies: string[] }>;
}

/**
 * Boot an application with the cookie provider registered, the way a real
 * bootstrap does: config, provider, router, kernel, boot.
 */
async function cookieApp(config: Record<string, any> = {}): Promise<Harness> {
  const app = new Application('/test');
  app.instance('config', new Config(config));

  app.register(CookieServiceProvider);

  const router = new Router(app);
  app.singleton('router', () => router);

  const kernel = new Kernel(app);
  app.instance('kernel', kernel);

  await app.boot();

  Facade.setFacadeApplication(app);
  Facade.clearResolvedInstances();

  const jar = app.make<CookieJar>('cookie');

  async function request(method: string, url: string, headers: Record<string, string> = {}) {
    const captured = await handle(kernel, method, url, { headers });

    return { body: captured.body, cookies: captured.cookies };
  }

  return { app, router, kernel, jar, request };
}

/**
 * An application without the middleware - the control group that proves the
 * middleware (and only the middleware) is what puts queued cookies on the wire
 */
async function jarOnlyApp(jar: CookieJar): Promise<{ kernel: Kernel; router: Router }> {
  const app = new Application('/test');
  app.instance('config', new Config({}));
  app.instance('cookie', jar);

  const router = new Router(app);
  app.singleton('router', () => router);

  const kernel = new Kernel(app);
  app.instance('kernel', kernel);

  await app.boot();

  return { kernel, router };
}

describe('AddQueuedCookiesToResponse', () => {
  afterEach(() => {
    travelBack();
    Facade.clearResolvedInstances();
  });

  it('sends a queued cookie with the next response (AC)', async () => {
    const { router, request } = await cookieApp();

    router.get('/queue', () => {
      cookie().queue('theme', 'dark', 60);

      return 'ok';
    });

    const response = await request('GET', '/queue');

    expect(response.body).toBe('ok');
    expect(cookieValue(response.cookies, 'theme')).toBe('dark');
    expect(cookieHeader(response.cookies, 'theme')).toContain('Max-Age=3600');
    expect(cookieHeader(response.cookies, 'theme')).toContain('HttpOnly');
  });

  it('picks up cookies queued by middleware ahead of the route', async () => {
    const { app, router, kernel } = await cookieApp();

    const tagVisits: Middleware = (req, res, next) => {
      app.make<CookieQueueingFactory>('cookie').queue('visited', '1', 0, '/');

      return next();
    };

    kernel.use(tagVisits);
    router.get('/page', () => 'page');

    const response = await handle(kernel, 'GET', '/page');

    expect(cookieValue(response.cookies, 'visited')).toBe('1');
  });

  it('keeps cookies queued under different paths apart (AC)', async () => {
    const { router, request } = await cookieApp();

    router.get('/paths', () => {
      cookie().queue('session', 'admin', 60, '/admin');
      cookie().queue('session', 'api', 60, '/api');

      return 'ok';
    });

    const response = await request('GET', '/paths');
    const scoped = response.cookies.filter((entry) => entry.startsWith('session='));

    expect(scoped).toHaveLength(2);
    expect(scoped.some((entry) => entry.includes('Path=/admin') && entry.includes('admin'))).toBe(true);
    expect(scoped.some((entry) => entry.includes('Path=/api') && entry.includes('api'))).toBe(true);
  });

  it('replaces a re-queued name/path and honours unqueue (AC)', async () => {
    const { router, request } = await cookieApp();

    router.get('/replace', () => {
      cookie().queue('theme', 'dark', 60);
      cookie().queue('theme', 'light', 120);
      cookie().queue('drop', 'me', 60);
      cookie().unqueue('drop');
      cookie().queue('keep', 'me', 60, '/admin');
      cookie().queue('keep', 'me too', 60, '/api');
      cookie().unqueue('keep', '/admin');

      return 'ok';
    });

    const response = await request('GET', '/replace');

    expect(response.cookies.filter((entry) => entry.startsWith('theme='))).toHaveLength(1);
    expect(cookieValue(response.cookies, 'theme')).toBe('light');
    expect(cookieValue(response.cookies, 'drop')).toBeUndefined();
    expect(response.cookies.filter((entry) => entry.startsWith('keep='))).toHaveLength(1);
    expect(cookieHeader(response.cookies, 'keep')).toContain('Path=/api');
  });

  it('writes direct and queued cookies through the same rules, keeping both (AC)', async () => {
    travelTo('2026-06-01T12:00:00.000Z');
    freezeTime();

    const { router, request } = await cookieApp();

    router.get('/mixed', (_req: Request, res: Response) => {
      res.cookie('direct', 'shared', {
        maxAge: 3600,
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        expires: new Date(Date.now() + 3600 * 1000),
      });

      cookie().queue('queued', 'shared', 60, '/', null, true);

      return res.send('ok');
    });

    const response = await request('GET', '/mixed');

    const direct = cookieHeader(response.cookies, 'direct')!;
    const queued = cookieHeader(response.cookies, 'queued')!;

    expect(direct).toBeDefined();
    expect(queued).toBeDefined();
    expect(direct.replace(/^direct=/, 'queued=')).toBe(queued);

    // Neither set is lost, and nothing lands twice
    expect(response.cookies).toHaveLength(2);
  });

  it('lets a later write for the same target replace the earlier one', async () => {
    const { router, request } = await cookieApp();

    router.get('/same', (_req: Request, res: Response) => {
      res.cookie('theme', 'first');
      res.cookie('theme', 'second');

      return res.send('ok');
    });

    const response = await request('GET', '/same');

    expect(response.cookies).toHaveLength(1);
    expect(cookieValue(response.cookies, 'theme')).toBe('second');
  });

  it('attaches queued cookies to a response object the route returns', async () => {
    const { router, request } = await cookieApp();

    router.get('/json', () => {
      cookie().queue('api', 'token', 60);

      return { queued: true };
    });

    const response = await request('GET', '/json');

    expect(JSON.parse(response.body)).toEqual({ queued: true });
    expect(cookieValue(response.cookies, 'api')).toBe('token');
  });

  it('serializes special characters, raw values and SameSite=None over HTTP', async () => {
    const { router, request } = await cookieApp();

    router.get('/odd', () => {
      cookie().queue('user pref', 'a b;c="x"');
      cookie().queue('raw', 'plain|value', 0, '/', null, null, true, true);
      cookie().queue('embed', '1', 60, '/', null, null, true, false, 'None');

      return 'ok';
    });

    const response = await request('GET', '/odd');

    expect(cookieValue(response.cookies, 'user%20pref')).toBe('a b;c="x"');
    expect(cookieHeader(response.cookies, 'raw')).toContain('plain|value;');
    expect(cookieHeader(response.cookies, 'embed')).toContain('SameSite=None');
    expect(cookieHeader(response.cookies, 'embed')).toContain('Secure');
  });

  it('does not leak queued cookies into the next request (AC)', async () => {
    const { router, request, jar } = await cookieApp();

    router.get('/one', () => {
      cookie().queue('theme', 'dark', 60);

      return 'ok';
    });
    router.get('/two', () => 'plain');

    const first = await request('GET', '/one');
    expect(cookieValue(first.cookies, 'theme')).toBe('dark');
    expect(jar.getQueuedCookies()).toEqual([]);

    const second = await request('GET', '/two');

    expect(second.cookies).toEqual([]);
    expect(cookieValue(second.cookies, 'theme')).toBeUndefined();
  });

  it('empties the jar when a request ends without sending the cookie', async () => {
    const jar = new CookieJar();
    const { kernel, router } = await jarOnlyApp(jar);

    // No AddQueuedCookiesToResponse in this stack: the queued cookie never
    // reaches the wire...
    router.get('/queue', () => {
      jar.queue('theme', 'dark', 60);

      return 'ok';
    });

    const response = await handle(kernel, 'GET', '/queue');

    expect(response.cookies).toEqual([]);

    // ...and the request boundary clears the queue, so the next request -
    // even one with the middleware installed - starts clean
    expect(jar.getQueuedCookies()).toEqual([]);
  });

  it('builds over an explicit jar for tests and embedders', async () => {
    const jar = new CookieJar();
    const middleware = makeAddQueuedCookiesToResponse(() => jar);
    const captured = captureResponse();
    const res = new Response(captured.raw);

    jar.queue('flash', 'see you', 0, '/');

    await middleware(new Request(createRawRequest('GET', '/')), res, async () => undefined);

    res.send('done');

    expect(cookieValue(captured.cookies, 'flash')).toBe('see you');
    expect(jar.getQueuedCookies()).toEqual([]);
  });

  it('does nothing when the application has no cookie jar', async () => {
    const captured = captureResponse();
    const res = new Response(captured.raw);

    await makeAddQueuedCookiesToResponse(() => null)(
      new Request(createRawRequest('GET', '/')),
      res,
      async () => undefined
    );

    res.send('done');

    expect(captured.cookies).toEqual([]);
  });

  it('is the container-resolved middleware the Kernel can carry directly', async () => {
    const { app, router, kernel } = await cookieApp();

    kernel.use(AddQueuedCookiesToResponse);
    router.get('/helper', () => {
      app.make<CookieQueueingFactory>('cookie').queue('via', 'container', 60);

      return 'ok';
    });

    const response = await handle(kernel, 'GET', '/helper');

    expect(cookieValue(response.cookies, 'via')).toBe('container');
  });
});

describe('CookieServiceProvider', () => {
  it('binds the jar and fills in the cookie configuration', async () => {
    const { app, jar } = await cookieApp({ cookie: { path: '/shop', same_site: 'Strict' } });

    expect(app.bound('cookie')).toBe(true);
    expect(app.make<CookieJar>('cookie')).toBe(jar);
    expect(app.make<Config>('config').get('cookie')).toEqual({ path: '/shop', same_site: 'Strict' });
  });

  it('reads its defaults from the session section, as Laravel does', async () => {
    const { jar } = await cookieApp({ session: { path: '/admin', domain: 'orchestr.test', same_site: 'Strict' } });

    expect(jar.getConfig()).toEqual({
      path: '/admin',
      domain: 'orchestr.test',
      secure: undefined,
      same_site: 'Strict',
    });
  });

  it('lets the cookie section override the session one', async () => {
    const { jar } = await cookieApp({
      session: { path: '/admin', same_site: 'Strict' },
      cookie: { path: '/', same_site: 'Lax' },
    });

    expect(jar.getConfig().path).toBe('/');
    expect(jar.getConfig().same_site).toBe('Lax');
  });

  it('installs the middleware once, however often it is registered', async () => {
    const app = new Application('/test');
    app.instance('config', new Config({}));

    const router = new Router(app);
    app.singleton('router', () => router);

    const kernel = new Kernel(app);
    app.instance('kernel', kernel);

    // An application that already carried the middleware by hand keeps one copy
    kernel.use(AddQueuedCookiesToResponse);

    app.register(CookieServiceProvider);
    await app.boot();

    expect(kernel.getMiddleware().filter((entry) => entry === AddQueuedCookiesToResponse)).toHaveLength(1);

    app.register(CookieServiceProvider);

    expect(kernel.getMiddleware().filter((entry) => entry === AddQueuedCookiesToResponse)).toHaveLength(1);
  });
});

describe('Cookie facade and helper', () => {
  it('reaches the jar statically, like the Cookie facade', async () => {
    const { router, request, jar } = await cookieApp();

    router.get('/facade', () => {
      CookieFacade.queue('via', 'facade', 60);
      CookieFacade.queue(CookieFacade.forever('stay', 'on'));
      CookieFacade.expire('gone');

      const queued = CookieFacade.getQueuedCookies().map((cookie) => cookie.name);

      return JSON.stringify(queued);
    });

    const response = await request('GET', '/facade');

    expect(JSON.parse(response.body)).toEqual(['via', 'stay', 'gone']);
    expect(cookieValue(response.cookies, 'stay')).toBe('on');
    expect(cookieHeader(response.cookies, 'stay')).toContain(`Max-Age=${400 * 24 * 60 * 60}`);
    expect(cookieHeader(response.cookies, 'gone')).toContain('Max-Age=0');
    expect(jar.hasQueued('via')).toBe(false);
  });

  it('drops a cookie queued after the response was already written', async () => {
    const { router, request, jar } = await cookieApp();

    router.get('/late', (_req: Request, res: Response) => {
      res.send('ok');
      jar.queue('late', 'too late');

      expect(jar.hasQueued('late')).toBe(true);
    });

    const first = await request('GET', '/late');
    const second = await request('GET', '/late');

    expect(first.cookies).toEqual([]);
    expect(second.cookies).toEqual([]);
    expect(jar.getQueuedCookies()).toEqual([]);
  });

  it('builds cookies through the cookie() helper', async () => {
    const { jar } = await cookieApp({ cookie: { path: '/shop', same_site: 'Strict' } });

    const built = cookie('theme', 'dark', 60);

    expect(built).toBeInstanceOf(CookieValue);
    expect(built.path).toBe('/shop');
    expect(built.sameSite).toBe('Strict');
    expect(built.maxAge).toBe(3600);

    // Called without a name, the helper hands back the jar itself
    expect(cookie()).toBe(jar);
  });

  it('throws a helpful error when no jar is bound', () => {
    const app = new Application('/test');
    app.instance('config', new Config({}));

    expect(() => cookie('theme', 'dark')).toThrow(/CookieServiceProvider/);
  });
});
