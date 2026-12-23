/**
 * Route caching parity for the extended DSL (ticket 081)
 *
 * Cached collections must dispatch exactly like uncached ones for everything
 * the new registration APIs generate, and cache-unsafe attributes (closures,
 * controller tuples, function middleware, missing callbacks, non-JSON
 * defaults) must fail loudly rather than silently change behaviour.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Application } from '@/Foundation/Application';
import { Controller } from '@/Routing/Controller';
import { Request } from '@/Routing/Request';
import { Response } from '@/Routing/Response';
import { Route } from '@/Routing/Route';
import { RouteCache, ROUTE_CACHE_VERSION } from '@/Routing/RouteCache';
import { Router } from '@/Routing/Router';

class CachedUserController extends Controller {
  index() {
    return 'user index';
  }
  show() {
    return 'user show';
  }
  store() {
    return 'user store';
  }
  create() {
    return 'user create';
  }
  edit() {
    return 'user edit';
  }
  update() {
    return 'user update';
  }
  destroy() {
    return 'user destroy';
  }
}

class CachedFallbackController extends Controller {
  index() {
    return 'fallback';
  }
}

const web = (_req: any, _res: any, next: () => void) => next();

/** A stable comparable view of everything the cache promises to preserve */
function routeSignature(route: Route): string {
  return [
    route.methods.join('|'),
    route.uri,
    route.name ?? '',
    route.getActionName(),
    JSON.stringify(route.wheres),
    route.domain ?? '',
    JSON.stringify(route.getDefaults()),
    route.prefixAttribute,
    String(route.scopedBindings),
    String(route.withTrashedBindings),
    String(route.isFallback),
    JSON.stringify(route.getMiddleware()),
    JSON.stringify(route.excludedMiddleware),
  ].join(' :: ');
}

describe('cached vs uncached route collections', () => {
  let base: string;
  let app: Application;
  let router: Router;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'orchestr-route-cache-dsl-'));
    app = new Application(base);
    router = new Router(app);

    app.bind('UserController', CachedUserController);
    app.bind('FallbackController', CachedFallbackController);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    delete process.env.APP_ROUTES_CACHE;
  });

  function defineRoutes(target: Router): void {
    target.aliasMiddleware('web', web);

    // Resource with options, inside merged registrar attributes
    target
      .prefix('api')
      .name('v1')
      .middleware('web')
      .where({ user: '[0-9]+' })
      .resource('users', 'UserController', {
        except: ['create', 'edit'],
        names: { index: 'users.feed' },
      });

    // Singleton + soft-deletable resource
    target.singleton('profile', 'UserController', { destroyable: true });
    target.softDeletableResources({ posts: 'UserController' });

    // Controller group with a string controller and bare method actions
    target
      .controller('UserController')
      .domain('acme.test')
      .group(() => {
        target.get('/report', 'index').withoutMiddleware('web');
      });

    // Scoped nested group and redirect/view/fallback routes
    target.group({ prefix: 'legacy', scopeBindings: true }, () => {
      target.get('/items/:item', 'UserController@show').where('item', '[0-9]+');
    });

    target.redirect('/here', '/there', 307);
    target.permanentRedirect('/old', '/new');
    target.view('/welcome', 'welcome', { name: 'Ada' }, 200, { 'X-View': 'yes' });
    target.fallback('FallbackController@index');
  }

  function hydrate(targetApp: Application): Router {
    const second = new Router(targetApp);
    targetApp.bind('UserController', CachedUserController);
    targetApp.bind('FallbackController', CachedFallbackController);
    second.aliasMiddleware('web', web);

    return second;
  }

  async function dispatchOn(
    target: Router,
    method: string,
    url: string,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: string; headers: Record<string, string> }> {
    const raw = new IncomingMessage(new Socket());
    raw.method = method;
    raw.url = url;
    raw.headers = headers;

    const request = new Request(raw);
    const serverResponse = new ServerResponse(request.raw);
    const chunks: string[] = [];
    const sentHeaders: Record<string, string> = {};
    serverResponse.end = ((data?: any) => {
      if (data !== undefined && data !== null) {
        chunks.push(String(data));
      }
    }) as any;
    serverResponse.setHeader = ((name: string, value: any) => {
      sentHeaders[name] = String(value);
    }) as any;

    const response = new Response(serverResponse);
    await target.dispatch(request, response);

    return { status: serverResponse.statusCode, body: chunks.join(''), headers: sentHeaders };
  }

  it('restores every new attribute identically', () => {
    defineRoutes(router);

    new RouteCache(app).cache(router); // sanity: the collection is cacheable

    const restored = hydrate(new Application(base));
    expect(new RouteCache(app).restore(restored)).toBe(router.getRoutes().length);

    expect(restored.getRoutes().map(routeSignature)).toEqual(router.getRoutes().map(routeSignature));
  });

  it('produces identical dispatch results through a real JSON round-trip', async () => {
    defineRoutes(router);

    const cache = new RouteCache(app);
    const path = cache.cache(router);

    expect(path).toBe(join(base, 'bootstrap/cache/routes.json'));
    const document = JSON.parse(readFileSync(path, 'utf-8'));
    expect(document.version).toBe(ROUTE_CACHE_VERSION);

    const secondApp = new Application(base);
    const restored = hydrate(secondApp);

    expect(new RouteCache(secondApp).restore(restored)).toBeGreaterThan(0);

    const requests: Array<[string, string, Record<string, string>?]> = [
      ['GET', '/api/users'],
      ['POST', '/api/users'],
      ['GET', '/api/users/5'],
      ['GET', '/api/users/create'],
      ['DELETE', '/api/users/5'],
      ['GET', '/profile'],
      ['DELETE', '/profile'],
      ['GET', '/posts/7'],
      ['GET', '/legacy/items/9'],
      ['GET', '/here'],
      ['POST', '/here'],
      ['GET', '/old'],
      ['GET', '/welcome'],
      ['GET', '/nowhere'],
    ];

    for (const [method, url, headers] of requests) {
      const uncached = await dispatchOn(router, method, url, headers);
      const cached = await dispatchOn(restored, method, url, headers);

      expect([method, url, cached.status, cached.body]).toEqual([method, url, uncached.status, uncached.body]);
    }

    // Domain-constrained controller group: the host match survives the
    // round-trip; an unmatched host falls through to the fallback route on
    // both routers identically
    const fromAcme = await dispatchOn(restored, 'GET', '/report', { host: 'acme.test' });
    expect(fromAcme.status).toBe(200);
    expect(fromAcme.body).toBe('user index');

    const fromAcmeUncached = await dispatchOn(router, 'GET', '/report', { host: 'acme.test' });
    expect([fromAcmeUncached.status, fromAcmeUncached.body]).toEqual([200, 'user index']);

    const wrongHost = await dispatchOn(restored, 'GET', '/report', { host: 'other.test' });
    const wrongHostUncached = await dispatchOn(router, 'GET', '/report', { host: 'other.test' });
    expect([wrongHost.status, wrongHost.body]).toEqual([wrongHostUncached.status, wrongHostUncached.body]);
    expect(wrongHost.body).toBe('fallback'); // the domain route skipped, fallback answered

    // Names and URLs survive the round-trip too
    expect(restored.getByName('users.feed')!.uri).toBe(router.getByName('users.feed')!.uri);
    expect(restored.getByName('v1.users.show')!.uri).toBe('/api/users/:user');
    expect(restored.getByName('posts.show')!.allowsTrashedBindings()).toBe(true);
  });

  it('keeps the built-in redirect/view controllers cacheable', async () => {
    router.redirect('/a', '/b');
    router.view('/c', 'template');

    new RouteCache(app).cache(router);

    const restored = hydrate(new Application(base));
    expect(new RouteCache(app).restore(restored)).toBe(2);

    const redirect = restored.getRoutes().find((route) => route.uri === '/a')!;
    expect(String(redirect.action)).toContain('RedirectController@__invoke');
    expect(redirect.getDefaults().destination).toBe('/b');

    const res = await dispatchOn(restored, 'GET', '/a');
    expect(res.status).toBe(302);
    expect(res.headers['Location']).toBe('/b');

    const viewRes = await dispatchOn(restored, 'GET', '/c');
    expect(viewRes.body).toContain('View: template');
  });

  it('refuses cache-unsafe attributes with clear errors', () => {
    const cache = new RouteCache(app);

    const withClosure = new Router(app);
    withClosure.get('/closure', () => 'nope');
    expect(() => cache.serialize(withClosure)).toThrow('Uses Closure.');

    const withFunctionMiddleware = new Router(app);
    withFunctionMiddleware.get('/fn-mw', 'UserController@index').middleware(() => undefined);
    expect(() => cache.serialize(withFunctionMiddleware)).toThrow(/inline function middleware/);

    const withTuple = new Router(app);
    withTuple.get('/tuple', [CachedUserController, 'index']);
    expect(() => cache.serialize(withTuple)).toThrow(/controller class reference/);

    const withMissing = new Router(app);
    withMissing.get('/missing', 'UserController@index').missing(() => undefined);
    expect(() => cache.serialize(withMissing)).toThrow(/missing-binding callback/);
  });

  it('rejects non-JSON defaults instead of dropping them', () => {
    router.get('/users/:id', 'UserController@show').defaults('resolve', () => 'live');

    expect(() => new RouteCache(app).serialize(router)).toThrow(/default values are not[\s\S]*serializable/);
  });

  it('rejects snapshots written by an older cache format', () => {
    router.get('/users', 'UserController@index');
    const path = new RouteCache(app).cache(router);
    const document = JSON.parse(readFileSync(path, 'utf-8'));
    document.version = ROUTE_CACHE_VERSION - 1;
    writeFileSync(path, JSON.stringify(document), 'utf-8');

    expect(() => new RouteCache(app).restore(new Router(app))).toThrow(/another cache format/);
  });

  it('refuses controller-group tuples that never reached string form', () => {
    // A class-referenced controller group keeps tuple actions, which JSON
    // cannot resolve - registration succeeds, caching refuses
    router.controller(CachedUserController).group(() => {
      router.get('/report', 'index');
    });

    expect(() => new RouteCache(app).serialize(router)).toThrow(/controller class reference/);
  });
});
