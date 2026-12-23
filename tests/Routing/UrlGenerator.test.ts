/**
 * UrlGenerator - named-route URL generation
 */

import { createApp, createRawRequest } from '@tests/Session/support';
import { describe, it, expect, beforeEach } from 'vitest';
import { URL } from '@/Facades/URL';
import { Config } from '@/Foundation/Config/Config';
import { Request } from '@/Routing/Request';
import { Route } from '@/Routing/Route';
import { UrlGenerator } from '@/Routing/UrlGenerator';
import { Facade } from '@/Support/Facade';
import { asset, query, secure_asset, secure_url, setGlobalApp, url } from '@/Support/helpers';
import { Uri } from '@/Support/Uri';

describe('UrlGenerator', () => {
  let routes: Map<string, Route>;
  let generator: UrlGenerator;

  beforeEach(() => {
    routes = new Map();
    generator = new UrlGenerator(() => routes);
  });

  function register(name: string, uri: string, configure?: (route: Route) => void): Route {
    const route = new Route(['GET', 'HEAD'], uri, () => {});
    route.setName(name);

    if (configure) {
      configure(route);
    }

    routes.set(name, route);
    return route;
  }

  describe('placeholder replacement', () => {
    it('replaces :param placeholders from a record', () => {
      register('users.show', '/users/:id');
      expect(generator.route('users.show', { id: 1 })).toBe('/users/1');

      register('users.posts.show', '/users/:user/posts/:post');
      expect(generator.route('users.posts.show', { user: 1, post: 22 })).toBe('/users/1/posts/22');
    });

    it('binds a scalar to the first declared parameter', () => {
      register('users.show', '/users/:id');
      expect(generator.route('users.show', 5)).toBe('/users/5');
    });

    it('binds array elements positionally', () => {
      register('users.posts.show', '/users/:user/posts/:post');
      expect(generator.route('users.posts.show', [1, 2])).toBe('/users/1/posts/2');
    });

    it('resolves models through getRouteKey()', () => {
      register('users.show', '/users/:id');

      const model = { getRouteKey: () => 42 };
      expect(generator.route('users.show', model as never)).toBe('/users/42');
      expect(generator.route('users.show', { id: model })).toBe('/users/42');
    });

    it('drops absent optional segments but keeps provided ones', () => {
      register('users.index', '/users/:id?');

      expect(generator.route('users.index')).toBe('/users');
      expect(generator.route('users.index', { id: 3 })).toBe('/users/3');
    });

    it('encodes parameter values', () => {
      register('users.show', '/users/:name');

      expect(generator.route('users.show', { name: 'john doe' })).toBe('/users/john%20doe');
      expect(generator.route('users.show', { name: 'a/b' })).toBe('/users/a%2Fb');
    });

    it('serves the root route as "/"', () => {
      register('home', '/');
      expect(generator.route('home')).toBe('/');
    });

    it('throws when a required parameter is missing', () => {
      register('users.show', '/users/:id');
      expect(() => generator.route('users.show')).toThrow(/missing required parameter \[id\]/);
    });

    it('throws for undefined route names', () => {
      expect(() => generator.route('ghost')).toThrow(/Route \[ghost\] not defined/);
    });
  });

  describe('query string', () => {
    it('appends unused parameters as a query string', () => {
      register('users.show', '/users/:id');

      expect(generator.route('users.show', { id: 1, page: 2 })).toBe('/users/1?page=2');
      expect(generator.route('users.show', { id: 1, page: 2, sort: 'name' })).toBe('/users/1?page=2&sort=name');
    });

    it('serializes lists with indexed keys', () => {
      register('users.show', '/users/:id');

      expect(generator.route('users.show', { id: 1, tags: ['a', 'b'] })).toBe('/users/1?tags%5B0%5D=a&tags%5B1%5D=b');
    });

    it('serializes nested objects with bracket keys', () => {
      register('users.show', '/users/:id');

      expect(generator.route('users.show', { id: 1, filter: { status: 'active' } })).toBe(
        '/users/1?filter%5Bstatus%5D=active'
      );
    });

    it('emits empty values for null parameters', () => {
      register('users.show', '/users/:id');

      expect(generator.route('users.show', { id: 1, flag: null })).toBe('/users/1?flag=');
    });

    it('leaves array leftovers in the query string', () => {
      register('users.show', '/users/:id');

      expect(generator.route('users.show', [5, 'leftover'])).toBe('/users/5?1=leftover');
    });
  });

  describe('domain support', () => {
    it('prefixes the generated path with the route domain', () => {
      register('users.show', '/users/:id', (route) => {
        route.domain = 'example.com';
      });

      expect(generator.route('users.show', { id: 1 })).toBe('http://example.com/users/1');
    });

    it('fills :params in the domain and consumes them', () => {
      register('dashboard', '/dashboard', (route) => {
        route.domain = ':account.example.com';
      });

      expect(generator.route('dashboard', { account: 'acme' })).toBe('http://acme.example.com/dashboard');
      expect(generator.route('dashboard', { account: 'acme', ref: 'nav' })).toBe(
        'http://acme.example.com/dashboard?ref=nav'
      );
    });

    it('throws when a required domain parameter is missing', () => {
      register('dashboard', '/dashboard', (route) => {
        route.domain = ':account.example.com';
      });

      expect(() => generator.route('dashboard')).toThrow(/missing required parameter \[account\]/);
    });
  });

  describe('group prefixes', () => {
    it('generates from the composed (group prefixed) URI', () => {
      // Routers compose the prefix into the route URI before naming; the
      // generator simply fills the stored URI.
      const route = register('v1.users.show', '/api/v1/users/:id');
      expect(generator.route('v1.users.show', { id: 9 })).toBe('/api/v1/users/9');
      expect(route.uri).toBe('/api/v1/users/:id');
    });
  });
});

/**
 * UrlGenerator - absolute URL surface: to/secure/asset/action/
 * current/previous/full/query, forced roots and schemes
 */
describe('UrlGenerator absolute URLs', () => {
  let routes: Map<string, Route>;
  let allRoutes: Route[];
  let request: any;
  let generator: UrlGenerator;

  function build(options: { rootNamespace?: string | null } = {}): UrlGenerator {
    routes = new Map();
    allRoutes = [];
    request = undefined;

    return new UrlGenerator(
      () => routes,
      () => null,
      {
        getRequest: () => request ?? null,
        getAllRoutes: () => allRoutes,
        rootNamespace: options.rootNamespace ?? null,
      }
    );
  }

  function register(name: string, uri: string, action: any = () => {}): Route {
    const route = new Route(['GET', 'HEAD'], uri, action);
    route.setName(name);
    routes.set(name, route);
    allRoutes.push(route);
    return route;
  }

  function bindRequest(url: string, headers: Record<string, string> = {}): void {
    request = new Request(createRawRequest('GET', url, { headers }));
  }

  beforeEach(() => {
    generator = build();
  });

  describe('to()', () => {
    it('passes values that already are URLs', () => {
      generator.forceRootUrl('http://example.com');

      expect(generator.to('http://other.test/x')).toBe('http://other.test/x');
      expect(generator.to('https://other.test/x')).toBe('https://other.test/x');
      expect(generator.to('//cdn.test/lib.js')).toBe('//cdn.test/lib.js');
      expect(generator.to('mailto:a@b.test')).toBe('mailto:a@b.test');
      expect(generator.to('tel:5551234')).toBe('tel:5551234');
      expect(generator.to('#section')).toBe('#section');
    });

    it('prefixes the forced root and normalizes slashes', () => {
      generator.forceRootUrl('http://example.com');

      expect(generator.to('foo/bar')).toBe('http://example.com/foo/bar');
      expect(generator.to('/foo')).toBe('http://example.com/foo');
      expect(generator.to('/foo/')).toBe('http://example.com/foo');
      expect(generator.to('')).toBe('http://example.com/');
    });

    it('appends extra parameters as path segments', () => {
      generator.forceRootUrl('http://example.com');

      expect(generator.to('users', [1, 'two'])).toBe('http://example.com/users/1/two');
      expect(generator.to('users', ['a b'])).toBe('http://example.com/users/a%20b');
      expect(generator.to('users?filter=1', [2])).toBe('http://example.com/users/2?filter=1');
    });

    it('honours the secure flag over the configured root', () => {
      generator.forceRootUrl('http://example.com');

      expect(generator.to('foo', [], true)).toBe('https://example.com/foo');
      expect(generator.to('foo', [], false)).toBe('http://example.com/foo');

      generator.forceRootUrl('https://example.com');

      expect(generator.to('foo', [], false)).toBe('http://example.com/foo');
    });

    it('answers root-relative paths with no root bound', () => {
      expect(generator.to('foo/bar')).toBe('/foo/bar');
    });

    it('derives the root from the bound request', () => {
      bindRequest('/anything', { host: 'example.com' });

      expect(generator.to('welcome')).toBe('http://example.com/welcome');

      bindRequest('/anything', { host: 'example.com:8080' });

      expect(generator.to('welcome')).toBe('http://example.com:8080/welcome');
    });
  });

  describe('secure()', () => {
    it('always produces an https URL', () => {
      generator.forceRootUrl('http://example.com');

      expect(generator.secure('foo')).toBe('https://example.com/foo');
      expect(generator.secure('users/1', [])).toBe('https://example.com/users/1');
    });
  });

  describe('route() absolutes', () => {
    it('prefixes the configured root and can stay relative on demand', () => {
      register('users.show', '/users/:id');
      generator.forceRootUrl('http://example.com');

      expect(generator.route('users.show', { id: 1 })).toBe('http://example.com/users/1');
      expect(generator.route('users.show', { id: 1 }, false)).toBe('/users/1');
    });

    it('sends domain routes through the active scheme', () => {
      const route = register('team', '/teams/:team');
      route.domain = 'sub.example.com';
      generator.forceRootUrl('http://ignored.test');
      generator.forceScheme('https');

      expect(generator.route('team', { team: 'a' })).toBe('https://sub.example.com/teams/a');
    });
  });

  describe('formatting primitives', () => {
    it('formatScheme resolves secure flags, forced schemes and requests', () => {
      expect(generator.formatScheme()).toBe('http://');
      expect(generator.formatScheme(true)).toBe('https://');
      expect(generator.formatScheme(false)).toBe('http://');

      generator.forceScheme('https');
      expect(generator.formatScheme()).toBe('https://');

      generator.forceScheme(null);
      bindRequest('/', { host: 'example.com' });
      expect(generator.formatScheme()).toBe('http://');
    });

    it('formatRoot swaps the scheme of the configured root', () => {
      generator.forceRootUrl('http://example.com/app');

      expect(generator.formatRoot('https://')).toBe('https://example.com/app');
      expect(generator.formatRoot('http://')).toBe('http://example.com/app');
      expect(generator.formatRoot('ftp://', 'http://cdn.test')).toBe('ftp://cdn.test');
      expect(generator.formatRoot('http://')).toBe('http://example.com/app');
    });

    it('format joins root and path', () => {
      expect(generator.format('http://example.com', 'foo')).toBe('http://example.com/foo');
      expect(generator.format('http://example.com/', '/foo/')).toBe('http://example.com/foo');
      expect(generator.format('', '/foo')).toBe('/foo');
      expect(generator.format('http://example.com', '')).toBe('http://example.com/');
    });

    it('forceHttps and forceRootUrl/useOrigin configure every builder', () => {
      register('users.show', '/users/:id');

      generator.forceHttps();
      expect(generator.formatScheme()).toBe('https://');

      generator.forceRootUrl('http://app.test');
      expect(generator.route('users.show', { id: 1 })).toBe('https://app.test/users/1');
      expect(generator.to('foo')).toBe('https://app.test/foo');

      generator.useOrigin('https://other.test/');
      expect(generator.to('foo')).toBe('https://other.test/foo');

      generator.useOrigin(null);
      expect(generator.to('foo')).toBe('/foo');
    });
  });

  describe('defaults()', () => {
    it('merges default named parameters under explicit values', () => {
      register('users.show', '/users/:id');
      generator.forceRootUrl('http://example.com');
      generator.defaults({ locale: 'en' });

      expect(generator.route('users.show', { id: 1 })).toBe('http://example.com/users/1?locale=en');
      expect(generator.route('users.show', { id: 1, locale: 'fr' })).toBe('http://example.com/users/1?locale=fr');
      expect(generator.getDefaultParameters()).toEqual({ locale: 'en' });
    });
  });

  describe('asset()', () => {
    it('prefixes the root, strips index.php and keeps absolute input', () => {
      generator.forceRootUrl('http://example.com/index.php');

      expect(generator.asset('img/logo.png')).toBe('http://example.com/img/logo.png');
      expect(generator.asset('/img/logo.png')).toBe('http://example.com/img/logo.png');
      expect(generator.asset('http://cdn.test/x.js')).toBe('http://cdn.test/x.js');
      expect(generator.secureAsset('img/logo.png')).toBe('https://example.com/img/logo.png');
    });

    it('uses the asset origin when configured', () => {
      generator.forceRootUrl('http://example.com');
      generator.useAssetOrigin('https://cdn.example.com');

      expect(generator.asset('img/logo.png')).toBe('https://cdn.example.com/img/logo.png');
      expect(generator.asset('http://elsewhere.test/x')).toBe('http://elsewhere.test/x');
    });

    it('assetFrom answers from an arbitrary root', () => {
      expect(generator.assetFrom('https://vendor.test', '/file.js')).toBe('https://vendor.test/file.js');
      expect(generator.assetFrom('http://vendor.test', 'dir/file.js', true)).toBe('https://vendor.test/dir/file.js');
    });
  });

  describe('action()', () => {
    it('resolves controller tuples and Controller@method strings', () => {
      class UserController {
        index() {}
      }
      class MemberController {
        index() {}
      }

      register('tuple', '/users/:id', [UserController as any, 'index']);
      register('string', '/members', 'MemberController@index' as any);
      generator.forceRootUrl('http://example.com');

      expect(generator.action([UserController, 'index'], { id: 5 })).toBe('http://example.com/users/5');
      expect(generator.action('MemberController@index')).toBe('http://example.com/members');
    });

    it('matches string actions against the root namespace', () => {
      generator = build({ rootNamespace: 'App\\Http\\Controllers' });
      register('prefixed', '/prefixed', 'UserController@index' as any);

      expect(generator.action('UserController@index', [], false)).toBe('/prefixed');
    });

    it('throws for unknown actions', () => {
      class MissingController {}

      expect(() => generator.action([MissingController as any, 'nope'])).toThrow(
        'Action MissingController@nope not defined.'
      );
    });
  });

  describe('current(), previous() and full()', () => {
    it('derive from the bound request', () => {
      bindRequest('/users/1?tab=profile', { host: 'example.com' });

      expect(generator.current()).toBe('http://example.com/users/1');
      expect(generator.full()).toBe('http://example.com/users/1?tab=profile');
    });

    it('drops the fragment from full()', () => {
      bindRequest('/docs?query=1#chapter', { host: 'example.com' });

      expect(generator.full()).toBe('http://example.com/docs?query=1');
    });

    it('respects the port and answers root-only paths', () => {
      bindRequest('/', { host: 'example.com:8080' });

      expect(generator.current()).toBe('http://example.com:8080/');
      expect(generator.full()).toBe('http://example.com:8080/');
    });

    it('without a bound request answers the configured root', () => {
      generator.forceRootUrl('http://example.com');

      expect(generator.current()).toBe('http://example.com/');
      expect(generator.full()).toBe('http://example.com');
      expect(generator.previous()).toBe('http://example.com/');
    });

    it('previous prefers the referer header and honours fallbacks', () => {
      generator.forceRootUrl('http://example.com');
      bindRequest('/now', { host: 'example.com', referer: 'https://laravel.com/docs' });

      expect(generator.previous()).toBe('https://laravel.com/docs');

      bindRequest('/now', { host: 'example.com' });

      expect(generator.previous('/welcome')).toBe('http://example.com/welcome');
      expect(generator.previous()).toBe('http://example.com/');
    });
  });

  describe('query()', () => {
    it('builds the path with merged query parameters', () => {
      generator.forceRootUrl('http://example.com');

      expect(generator.query('/users', { page: 2 })).toBe('http://example.com/users?page=2');
      expect(generator.query('/users?active=1', { page: 2 })).toBe('http://example.com/users?active=1&page=2');
      expect(generator.query('/users', { filter: { role: 'admin' } })).toBe(
        'http://example.com/users?filter%5Brole%5D=admin'
      );
      expect(generator.query('/users', {})).toBe('http://example.com/users');
      expect(generator.query('/users?q=a%20b')).toBe('http://example.com/users?q=a%20b');
    });
  });
});

/**
 * UrlGenerator - facade, helper and Uri integration
 */
describe('URL facade, helpers and Uri', () => {
  const KEY = '0123456789abcdef0123456789ABCDEF';

  function bootApp(): { router: ReturnType<typeof createApp>['router'] } {
    const { app, router } = createApp();

    app.instance('config', new Config({ app: { key: KEY } }));
    Facade.setFacadeApplication(app);
    Facade.clearResolvedInstance('url');
    setGlobalApp(app);

    return { router };
  }

  it('exposes route/asset URLs through the URL facade', () => {
    const { router } = bootApp();
    const route = router.get('/posts/:post', () => '');

    router.name('posts.show', route);
    router.getUrlGenerator().forceRootUrl('https://app.test');

    expect(URL.route('posts.show', { post: 1 })).toBe('https://app.test/posts/1');
    expect(URL.asset('build/app.css')).toBe('https://app.test/build/app.css');
    expect(URL.secure('ping')).toBe('https://app.test/ping');
    expect(URL.to('docs/installation')).toBe('https://app.test/docs/installation');
  });

  it('Uri route-building statics share the router generator', () => {
    const { router } = bootApp();
    const route = router.get('/posts/:post', () => '');

    router.name('posts.show', route);
    router.getUrlGenerator().forceRootUrl('https://app.test');

    expect(Uri.route('posts.show', { post: 7 }).value()).toBe('https://app.test/posts/7');
    expect(Uri.to('welcome').value()).toBe('https://app.test/welcome');
    expect(Uri.route('posts.show', { post: 7 }).withQuery({ page: 2 }).value()).toBe('https://app.test/posts/7?page=2');

    const signed = Uri.signedRoute('posts.show', { post: 7 });

    expect(signed.query().has('signature')).toBe(true);

    const request = new Request(
      createRawRequest('GET', signed.value().replace('https://app.test', ''), { headers: { host: 'app.test' } })
    );

    expect(router.hasValidSignature(request)).toBe(true);
  });

  it('url(), asset(), secure_url() and query() helpers drive the generator', () => {
    bootApp();

    url().forceRootUrl('http://helper.test');

    expect(url('/foo')).toBe('http://helper.test/foo');
    expect(url('/foo/bar', [1])).toBe('http://helper.test/foo/bar/1');
    expect(asset('img/x.png')).toBe('http://helper.test/img/x.png');
    expect(secure_url('foo')).toBe('https://helper.test/foo');
    expect(secure_asset('img/x.png')).toBe('https://helper.test/img/x.png');
    expect(query('/users', { page: 3 })).toBe('http://helper.test/users?page=3');
    expect(url()).toBeTypeOf('object');
  });
});
