/**
 * Routing and controller DSL parity (ticket 081)
 *
 * Covers the extended registration APIs (controller groups, resources,
 * apiResources, singletons, apiSingletons, softDeletableResources, match,
 * any, redirect, permanentRedirect, view), fluent/array group attribute
 * merging, the `can` authorization middleware, missing-binding callbacks,
 * and invokable controller dispatch - all through real Router instances and
 * the shared dispatch harness.
 */

import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Application } from '@/Foundation/Application';
import { ModelNotFoundException } from '@/Foundation/Exceptions/ModelNotFoundException';
import { Action } from '@/Routing/Action';
import { Controller } from '@/Routing/Controller';
import { Request } from '@/Routing/Request';
import { Response } from '@/Routing/Response';
import { Route } from '@/Routing/Route';
import { Router } from '@/Routing/Router';
import { RouteRegistrar } from '@/Routing/RouteRegistrar';
import { View } from '@/View/View';

// ---------------------------------------------------------------------------
// Controllers
// ---------------------------------------------------------------------------

class ReportController extends Controller {
  show(request: Request) {
    return 'controller show';
  }

  store(request: Request) {
    return 'controller store';
  }
}

class ProfileController extends Controller {
  show() {
    return 'profile show';
  }
  edit() {
    return 'profile edit';
  }
  update() {
    return 'profile update';
  }
  create() {
    return 'profile create';
  }
  store() {
    return 'profile store';
  }
  destroy() {
    return 'profile destroy';
  }
}

class AvatarController extends Controller {
  show() {
    return 'avatar show';
  }
  edit() {
    return 'avatar edit';
  }
  update() {
    return 'avatar update';
  }
}

class InvokableHome {
  __invoke() {
    return 'invokable controller';
  }
}

class NotInvokable {}

class GreetingController extends Controller {
  @Action()
  greet(request: Request, name: string) {
    return { greeted: name, path: request.path };
  }
}

interface DispatchResult {
  status: number;
  body: string;
  json: () => any;
  headers: Record<string, string>;
}

describe('routing and controller DSL', () => {
  let app: Application;
  let router: Router;

  beforeEach(() => {
    app = new Application('/test');
    router = new Router(app);
  });

  afterEach(() => {
    Route.flushPatterns();
  });

  function createRawRequest(method: string, url: string, headers: Record<string, string> = {}): IncomingMessage {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.url = url;
    req.headers = headers;

    return req;
  }

  async function dispatch(method: string, url: string, headers: Record<string, string> = {}): Promise<DispatchResult> {
    const request = new Request(createRawRequest(method, url, headers));

    const raw = new ServerResponse(request.raw);
    const chunks: string[] = [];
    const sentHeaders: Record<string, string> = {};
    raw.end = ((data?: any) => {
      if (data !== undefined && data !== null) {
        chunks.push(String(data));
      }
    }) as any;
    raw.setHeader = ((name: string, value: any) => {
      sentHeaders[name] = String(value);
    }) as any;

    const response = new Response(raw);
    await router.dispatch(request, response);

    return {
      status: raw.statusCode,
      body: chunks.join(''),
      json: () => JSON.parse(chunks.join('')),
      headers: sentHeaders,
    };
  }

  // -------------------------------------------------------------------------
  // Verb registration helpers
  // -------------------------------------------------------------------------

  describe('match / any / options', () => {
    it('match accepts lowercase methods like Laravel', () => {
      router.match(['get', 'post'], '/search', () => 'ok');

      expect(router.findRoute('GET', '/search')).not.toBeNull();
      expect(router.findRoute('POST', '/search')).not.toBeNull();
      expect(router.findRoute('PUT', '/search')).toBeNull();
    });

    it('any() responds to every verb including OPTIONS', () => {
      router.any('/health', () => 'ok');
      const route = router.findRoute('OPTIONS', '/health');

      expect(route).not.toBeNull();
      expect(route!.methods).toEqual(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
    });

    it('registers OPTIONS routes explicitly', () => {
      router.options('/preflight', () => 'preflight');

      expect(router.findRoute('OPTIONS', '/preflight')).not.toBeNull();
      expect(router.findRoute('GET', '/preflight')).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // redirect / permanentRedirect / view
  // -------------------------------------------------------------------------

  describe('redirect routes', () => {
    it('answers every verb with the redirect and carries its defaults', async () => {
      const route = router.redirect('/here', '/there');

      expect(route.getDefaults()).toEqual({ destination: '/there', status: 302 });
      expect(route.methods).toContain('POST');

      const post = await dispatch('POST', '/here');
      expect(post.status).toBe(302);
      expect(post.headers['Location']).toBe('/there');
    });

    it('permanentRedirect answers with 301', async () => {
      const route = router.permanentRedirect('/old', '/new');

      expect(route.getDefaults().status).toBe(301);

      const res = await dispatch('GET', '/old');
      expect(res.status).toBe(301);
      expect(res.headers['Location']).toBe('/new');
    });

    it('keeps group prefix and name composition', async () => {
      router.group({ prefix: 'legacy', name: 'moved' }, () => {
        router.redirect('/page', '/new-page', 307);
      });

      const res = await dispatch('GET', '/legacy/page');
      expect(res.status).toBe(307);
      expect(router.getByName('moved')?.uri).toBe('/legacy/page');
    });
  });

  describe('view routes', () => {
    it('renders through the registered view factory', async () => {
      app.instance('view', {
        make: (name: string, data: Record<string, any>) =>
          new View({ get: async () => `<h1>${data.name}</h1>` } as any, name, '/views', data),
      } as any);

      const route = router.view('/welcome', 'welcome', { name: 'Ada' });

      expect(route.getDefaults()).toEqual({ view: 'welcome', data: { name: 'Ada' }, status: 200, headers: {} });
      expect(route.methods).toEqual(['GET', 'HEAD']);

      const res = await dispatch('GET', '/welcome');
      expect(res.status).toBe(200);
      expect(res.body).toBe('<h1>Ada</h1>');
      expect(res.headers['Content-Type']).toBe('text/html');
    });

    it('applies custom status and headers', async () => {
      router.view('/teapot', 'teapot', {}, 418, { 'X-Brew': 'earl-grey' });

      const res = await dispatch('GET', '/teapot');

      expect(res.status).toBe(418);
      expect(res.headers['X-Brew']).toBe('earl-grey');
    });

    it('falls back to the built-in renderer when the view system is missing', async () => {
      router.view('/bye', 'bye', { x: 1 });

      const res = await dispatch('GET', '/bye');

      expect(res.status).toBe(200);
      expect(res.body).toContain('View: bye');
    });
  });

  // -------------------------------------------------------------------------
  // Controller groups and invokable controllers
  // -------------------------------------------------------------------------

  describe('Route.controller() groups', () => {
    it('resolves bare action strings to the controller', async () => {
      router.controller(ReportController).group(() => {
        router.get('/report', 'show');
        router.post('/report', 'store');
      });

      expect((await dispatch('GET', '/report')).body).toBe('controller show');
      expect((await dispatch('POST', '/report')).body).toBe('controller store');
    });

    it('keeps explicit Controller@method strings untouched', async () => {
      app.bind('OtherReports', ReportController);

      router.controller(ReportController).group(() => {
        router.get('/report', 'OtherReports@show');
      });

      expect((await dispatch('GET', '/report')).body).toBe('controller show');
    });

    it('binds string controller groups to container names', async () => {
      app.bind('reports', ReportController);

      router.controller('reports').group(() => {
        router.get('/report', 'show');
      });

      expect(router.findRoute('GET', '/report')!.action).toBe('reports@show');
      expect((await dispatch('GET', '/report')).body).toBe('controller show');
    });

    it('injects route parameters into group controller actions', async () => {
      router.controller(GreetingController).group(() => {
        router.get('/greet/:name', 'greet');
      });

      const res = await dispatch('GET', '/greet/ada');

      expect(res.json()).toEqual({ greeted: 'ada', path: '/greet/ada' });
    });

    it('dispatches invokable controllers from a bare container-bound name', async () => {
      app.singleton('InvokableHome', () => new InvokableHome());

      router.get('/home', 'InvokableHome');

      const res = await dispatch('GET', '/home');

      expect(res.body).toBe('invokable controller');
    });

    it('rejects bare string actions without __invoke', async () => {
      app.singleton('NotInvokable', () => new NotInvokable());

      router.get('/home', 'NotInvokable');

      const res = await dispatch('GET', '/home');

      expect(res.status).toBe(500);
      expect(res.body).toContain('Invalid route action: [NotInvokable]');
    });

    it('dispatches [Controller] tuples as invokable actions', async () => {
      router.get('/home', [InvokableHome]);

      const res = await dispatch('GET', '/home');

      expect(res.body).toBe('invokable controller');
      expect(router.findRoute('GET', '/home')!.getActionName()).toBe('InvokableHome@__invoke');
    });

    it('reports missing tuple methods clearly', async () => {
      router.get('/report', [ReportController, 'nope']);

      const res = await dispatch('GET', '/report');

      expect(res.status).toBe(500);
      expect(res.body).toContain('Method [nope] does not exist on controller [ReportController]');
    });
  });

  describe('group namespaces (nested controller names)', () => {
    it('prefixes string actions with the accumulated namespace', async () => {
      app.bind('Admin\\Users\\AccountController', ReportController);

      router.group({ namespace: 'Admin' }, () => {
        router.group({ namespace: 'Users' }, () => {
          router.get('/account', 'AccountController@show');
        });
      });

      expect(router.findRoute('GET', '/account')!.action).toBe('Admin\\Users\\AccountController@show');
      expect((await dispatch('GET', '/account')).body).toBe('controller show');
    });

    it('leaves backslash-qualified actions alone', () => {
      router.group({ namespace: 'Admin' }, () => {
        router.get('/absolute', '\\Root\\Controller@index');
      });

      expect(router.findRoute('GET', '/absolute')!.action).toBe('\\Root\\Controller@index');
    });
  });

  // -------------------------------------------------------------------------
  // Fluent groups
  // -------------------------------------------------------------------------

  describe('fluent registrar groups', () => {
    it('exposes the Laravel attribute methods', () => {
      const registrar = router
        .prefix('api')
        .domain('acme.test')
        .middleware('auth')
        .withoutMiddleware('throttle')
        .name('v1.')
        .where({ id: '[0-9]+' })
        .scopeBindings();

      expect(registrar).toBeInstanceOf(RouteRegistrar);
      expect(registrar.getAttributes()).toMatchObject({
        prefix: 'api',
        domain: 'acme.test',
        middleware: ['auth'],
        withoutMiddleware: ['throttle'],
        name: 'v1.',
        where: { id: '[0-9]+' },
        scopeBindings: true,
      });
    });

    it('rejects unknown attributes like Laravel', () => {
      expect(() => router.prefix('api').attribute('bogus' as never, true)).toThrow('Attribute [bogus] does not exist.');
    });

    it('registers a named, prefixed group and merges nesting in order', async () => {
      const outer = vi.fn((_req: any, _res: any, next: () => void) => next());
      const inner = vi.fn((_req: any, _res: any, next: () => void) => next());

      router
        .prefix('api')
        .middleware(outer)
        .group(() => {
          router
            .name('v1.users')
            .middleware(inner)
            .group(() => {
              router.get('/users/:id', () => ({ handled: true }));
            });
        });

      const route = router.findRoute('GET', '/api/users/7')!;

      expect(route).not.toBeNull();
      expect(route.middleware()).toEqual([outer, inner]);
      expect(route.getPrefix()).toBe('api');

      const res = await dispatch('GET', '/api/users/7');
      expect(res.json()).toEqual({ handled: true });
      expect(outer).toHaveBeenCalledTimes(1);
      expect(inner).toHaveBeenCalledTimes(1);
    });

    it('names unnamed group routes with the accumulated name prefix', () => {
      const route = router.name('home').get('/', () => 'welcome');

      expect(route.getName()).toBe('home');
      expect(router.getByName('home')).toBe(route);
    });

    it('composes registrar attributes with an enclosing group', async () => {
      router.group({ prefix: 'api', middleware: 'outer-alias' }, () => {
        router.prefix('v1').get('/ping', () => 'pong');
      });

      expect(router.findRoute('GET', '/api/v1/ping')).not.toBeNull();
    });

    it('applies domain from a fluent group', async () => {
      router.domain('acme.test').get('/dashboard', () => 'dash');

      expect((await dispatch('GET', '/dashboard', { host: 'acme.test' })).body).toBe('dash');
      expect((await dispatch('GET', '/dashboard', { host: 'other.test' })).status).toBe(404);
    });

    it('withoutMiddleware removes only the excluded entries', async () => {
      const web = vi.fn((_req: any, _res: any, next: () => void) => next());
      const api = vi.fn((_req: any, _res: any, next: () => void) => next());

      router.group({ middleware: [web, api] }, () => {
        router.group({ withoutMiddleware: api }, () => {
          router.get('/open', () => 'open');
        });
        router.get('/guarded', () => 'guarded');
      });

      expect((await dispatch('GET', '/open')).body).toBe('open');
      expect((await dispatch('GET', '/guarded')).body).toBe('guarded');
      expect(web).toHaveBeenCalledTimes(2);
      expect(api).toHaveBeenCalledTimes(1);
    });

    it('scopeBindings/withoutScopedBindings resolve with inner precedence', () => {
      let scoped: Route | undefined;
      let unscoped: Route | undefined;
      let inherited: Route | undefined;

      router.group({ scopeBindings: true }, () => {
        inherited = router.get('/a/:x/:y', () => {});

        router.group({ withoutScopedBindings: true }, () => {
          unscoped = router.get('/b/:x/:y', () => {});

          router.group({ scopeBindings: true }, () => {
            scoped = router.get('/c/:x/:y', () => {});
          });
        });
      });

      expect(inherited!.enforcesScopedBindings()).toBe(true);
      expect(unscoped!.enforcesScopedBindings()).toBe(false);
      expect(scoped!.enforcesScopedBindings()).toBe(true);
    });

    it('applies where constraints to matching parameters only', () => {
      router.group({ where: { id: '[0-9]+' } }, () => {
        router.get('/users/:id', () => {});
        router.get('/posts/:slug', () => {});
      });

      expect(router.findRoute('GET', '/users/1')).not.toBeNull();
      expect(router.findRoute('GET', '/users/abc')).toBeNull();
      expect(router.findRoute('GET', '/posts/anything')).not.toBeNull();
    });

    it('supports direct verb registration and match through the registrar', () => {
      const registrar = router.prefix('shop');

      registrar.post('/orders', () => 'created');
      registrar.match(['GET', 'POST'], '/search', () => 'searched');

      expect(router.findRoute('POST', '/shop/orders')).not.toBeNull();
      expect(router.findRoute('GET', '/shop/search')).not.toBeNull();
      expect(router.findRoute('DELETE', '/shop/search')).toBeNull();
    });

    it('routes a controller group fluently with middleware', async () => {
      const mw = vi.fn((_req: any, _res: any, next: () => void) => next());

      router
        .controller(ReportController)
        .prefix('reports')
        .middleware(mw)
        .group(() => {
          router.get('/', 'show');
        });

      expect((await dispatch('GET', '/reports')).body).toBe('controller show');
      expect(mw).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Resources, apiResources, singletons
  // -------------------------------------------------------------------------

  describe('resources / apiResources', () => {
    it('registers several resources at once', () => {
      const routes = router.resources({ photos: ProfileController, tags: AvatarController });

      expect(routes).toHaveLength(14);
      expect(router.getByName('photos.index')).toBeDefined();
      expect(router.getByName('tags.destroy')).toBeDefined();
    });

    it('registers several API resources at once', () => {
      const routes = router.apiResources({ photos: ProfileController });

      expect(routes.map((route) => route.name)).toEqual([
        'photos.index',
        'photos.store',
        'photos.show',
        'photos.update',
        'photos.destroy',
      ]);
    });

    it('applies middleware/withoutMiddleware/where/as options to generated routes', () => {
      const alias = vi.fn((_req: any, _res: any, next: () => void) => next());
      router.aliasMiddleware('owner', alias);

      const routes = router.resource('posts', ProfileController, {
        middleware: ['owner'],
        withoutMiddleware: [],
        where: { post: '[0-9]+' },
        as: 'blog',
      });

      expect(routes.every((route) => route.getMiddleware().includes('owner'))).toBe(true);
      expect(routes.find((route) => route.name === 'blog.posts.show')!.wheres.post).toBe('[0-9]+');
      expect(router.getByName('blog.posts.index')).toBeDefined();
      expect(router.findRoute('GET', '/posts/abc')).toBeNull();
    });

    it('attaches missing() only to parameter-carrying actions', () => {
      const callback = () => {};
      const routes = router.resource('posts', ProfileController, { missing: callback });

      expect(routes.find((r) => r.name === 'posts.index')!.getMissing()).toBeUndefined();
      expect(routes.find((r) => r.name === 'posts.store')!.getMissing()).toBeUndefined();
      expect(routes.find((r) => r.name === 'posts.show')!.getMissing()).toBe(callback);
      expect(routes.find((r) => r.name === 'posts.update')!.getMissing()).toBe(callback);
    });
  });

  describe('singleton registration', () => {
    it('registers show/edit/update with conventional names', () => {
      const routes = router.singleton('avatar', AvatarController);

      expect(routes.map((route) => [route.name, route.methods.join('|'), route.uri])).toEqual([
        ['avatar.show', 'GET|HEAD', '/avatar'],
        ['avatar.edit', 'GET|HEAD', '/avatar/edit'],
        ['avatar.update', 'PUT|PATCH', '/avatar'],
      ]);
    });

    it('creatable adds create/store/destroy', () => {
      const routes = router.singleton('profile', ProfileController, { creatable: true });

      expect(routes.map((route) => route.name)).toEqual([
        'profile.show',
        'profile.edit',
        'profile.update',
        'profile.create',
        'profile.store',
        'profile.destroy',
      ]);
    });

    it('destroyable adds only destroy', () => {
      expect(router.singleton('profile', ProfileController, { destroyable: true }).map((r) => r.name)).toEqual([
        'profile.show',
        'profile.edit',
        'profile.update',
        'profile.destroy',
      ]);
    });

    it('apiSingleton keeps store/show/update/destroy per the Laravel matrix', () => {
      expect(router.apiSingleton('avatar', AvatarController).map((r) => r.name)).toEqual([
        'avatar.show',
        'avatar.update',
      ]);

      expect(router.apiSingleton('image', ProfileController, { creatable: true }).map((r) => r.name)).toEqual([
        'image.show',
        'image.update',
        'image.store',
        'image.destroy',
      ]);
    });

    it('honours only/except against the expanded defaults', () => {
      const only = router.singleton('profile', ProfileController, { creatable: true, only: ['show'] });
      expect(only.map((r) => r.name)).toEqual(['profile.show']);

      const except = router.singleton('user', ProfileController, { destroyable: true, except: ['show'] });
      expect(except.map((r) => r.name)).toEqual(['user.edit', 'user.update', 'user.destroy']);
    });

    it('builds nested singletons off the parent parameter', () => {
      const routes = router.singleton('videos.thumbnail', AvatarController, { destroyable: true });

      expect(routes.map((route) => [route.name, route.uri])).toEqual([
        ['videos.thumbnail.show', '/videos/:video/thumbnail'],
        ['videos.thumbnail.edit', '/videos/:video/thumbnail/edit'],
        ['videos.thumbnail.update', '/videos/:video/thumbnail'],
        ['videos.thumbnail.destroy', '/videos/:video/thumbnail'],
      ]);
    });

    it('supports the slash-prefixed form as a URI prefix', async () => {
      router.singleton('/user/avatar', AvatarController);

      expect((await dispatch('GET', '/user/avatar')).body).toBe('avatar show');
      expect(router.getByName('avatar.show')!.uri).toBe('/user/avatar');
    });

    it('dispatches singleton routes to the controller', async () => {
      router.singleton('avatar', AvatarController);

      expect((await dispatch('GET', '/avatar')).body).toBe('avatar show');
      expect((await dispatch('GET', '/avatar/edit')).body).toBe('avatar edit');
      expect((await dispatch('PUT', '/avatar')).body).toBe('avatar update');
      expect((await dispatch('PATCH', '/avatar')).body).toBe('avatar update');
      expect((await dispatch('DELETE', '/avatar')).status).toBe(405);
    });

    it('registers via singletons()/apiSingletons()', () => {
      const routes = router.singletons({ avatar: AvatarController, cover: AvatarController });

      expect(routes).toHaveLength(6);
      expect(router.getByName('cover.update')).toBeDefined();
    });
  });

  describe('softDeletableResources', () => {
    it('flags the item routes for trashed bindings', () => {
      const routes = router.softDeletableResources({ posts: ProfileController });

      const trashed = routes.filter((route) => route.allowsTrashedBindings()).map((route) => route.name);

      expect(trashed).toEqual(['posts.show', 'posts.edit', 'posts.update']);
      expect(routes.find((r) => r.name === 'posts.destroy')!.allowsTrashedBindings()).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // can authorization and missing callbacks
  // -------------------------------------------------------------------------

  describe('can authorization middleware', () => {
    it('routes through the can alias with ability arguments', async () => {
      const seen: any[] = [];
      router.aliasMiddleware('can', ((_req: any, _res: any, next: () => void, ...args: any[]) => {
        seen.push(args);

        return next();
      }) as any);

      router.can('update', 'post').get('/posts/:post', () => 'ok');

      const res = await dispatch('GET', '/posts/1');

      expect(res.status).toBe(200);
      expect(seen).toEqual([['update', 'post']]);
    });

    it('route-level can() gates the route', async () => {
      const deny = vi.fn((req: any, res: Response) => res.status(403).send('forbidden'));
      router.aliasMiddleware('can', deny as any);

      router.get('/posts/:post', () => 'ok').can('view', 'post');

      const res = await dispatch('GET', '/posts/1');
      expect(res.status).toBe(403);
      expect(deny).toHaveBeenCalledTimes(1);
    });
  });

  describe('missing() callbacks', () => {
    it('answers a failed binding with the callback result', async () => {
      router.bind('post', () => {
        throw ModelNotFoundException.forModel(Object, ['9']);
      });

      router
        .get('/posts/:post', () => 'found')
        .missing((request: Request, model, ids) => ({ missing: true, path: request.path, ids }));

      const res = await dispatch('GET', '/posts/9');

      expect(res.status).toBe(200);
      expect(res.json()).toEqual({ missing: true, path: '/posts/9', ids: ['9'] });
    });

    it('dispatches missingUsing controllers resolved from the container', async () => {
      class GoneController {
        __invoke(request: Request, model: Function | undefined, ids: Array<string | number>) {
          return { gone: ids };
        }
      }
      app.singleton(GoneController, () => new GoneController());

      router.bind('post', () => {
        throw ModelNotFoundException.forModel(Object, ['42']);
      });

      router.get('/posts/:post', () => 'found').missingUsing(GoneController);

      const res = await dispatch('GET', '/posts/42');

      expect(res.json()).toEqual({ gone: ['42'] });
    });

    it('still fails to 404 without a callback', async () => {
      router.bind('post', () => {
        throw ModelNotFoundException.forModel(Object, ['1']);
      });
      router.get('/posts/:post', () => 'found');

      expect((await dispatch('GET', '/posts/1')).status).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Registrar attribute passthrough for resources
  // -------------------------------------------------------------------------

  describe('registrar resources', () => {
    it('merges middleware, where and the name prefix into resource options', () => {
      const mw = vi.fn((_req: any, _res: any, next: () => void) => next());

      router
        .prefix('api')
        .name('blog')
        .middleware('auth')
        .where({ post: '[0-9]+' })
        .resource('posts', ProfileController);

      const show = router.getByName('blog.posts.show');
      const index = router.getByName('blog.posts.index');

      expect(show!.uri).toBe('/api/posts/:post');
      expect(index!.getMiddleware()).toEqual(['auth']);
      expect(show!.wheres.post).toBe('[0-9]+');
    });

    it('registers singletons through the registrar frame', async () => {
      router.prefix('user').singleton('profile', ProfileController, { destroyable: true });

      const res = await dispatch('GET', '/user/profile');
      expect(res.body).toBe('profile show');

      expect(router.findRoute('DELETE', '/user/profile')).not.toBeNull();
    });

    it('applies parameters and constraints to nested singletons', () => {
      router.singleton('v.thumbnail', AvatarController, { parameters: { v: 'video' }, where: { video: '[0-9]+' } });

      const show = router.getByName('v.thumbnail.show');

      expect(show!.uri).toBe('/v/:video/thumbnail');
      expect(show!.wheres.video).toBe('[0-9]+');
      expect(router.findRoute('GET', '/v/12/thumbnail')).not.toBeNull();
      expect(router.findRoute('GET', '/v/x/thumbnail')).toBeNull();
    });
  });

  describe('array-form group attributes', () => {
    it('controller + missing flow through group({})', async () => {
      const missing = () => 'gone';

      router.group({ controller: ReportController, missing }, () => {
        router.get('/r', 'show');
      });

      const route = router.findRoute('GET', '/r')!;

      expect(route.action).toEqual([ReportController, 'show']);
      expect((await dispatch('GET', '/r')).body).toBe('controller show');
      expect(route.getMissing()).toBe(missing);
    });

    it('the as attribute names routes that never get an explicit name', () => {
      let route: Route | undefined;

      router.group({ as: 'panel.' }, () => {
        route = router.get('/dashboard', () => 'x');
      });

      expect(route!.namePrefix).toBe('panel');
      expect(route!.getName()).toBe('panel');
      expect(router.getByName('panel')).toBe(route);
    });
  });

  describe('registrar missing callback', () => {
    it('attaches missing() to routes registered through the registrar', () => {
      const handler = () => undefined;

      const route = router
        .prefix('shop')
        .missing(handler)
        .get('/items/:item', () => 'ok');

      expect(route.getMissing()).toBe(handler);
      expect(route.uri).toBe('/shop/items/:item');
    });
  });
});
