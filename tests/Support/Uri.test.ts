/**
 * Uri - immutable URI parsing, building and query manipulation
 */

import { describe, it, expect, afterEach } from 'vitest';
import { Uri, parseQueryString, buildQueryString } from '@/Support/Uri';

describe('Uri', () => {
  afterEach(() => {
    Uri.flushMacros();
    Uri.setUrlGeneratorResolver(null);
  });

  describe('parsing', () => {
    it('exposes every component of a full URI', () => {
      const uri = Uri.of('https://user:pass@example.com:8443/a?b=1#c');

      expect(uri.scheme()).toBe('https');
      expect(uri.user()).toBe('user');
      expect(uri.password()).toBe('pass');
      expect(uri.host()).toBe('example.com');
      expect(uri.port()).toBe(8443);
      expect(uri.path()).toBe('a');
      expect(uri.query().value()).toBe('b=1');
      expect(uri.query().get('b')).toBe('1');
      expect(uri.fragment()).toBe('c');
      expect(uri.authority()).toBe('user:pass@example.com:8443');
      expect(uri.origin()).toBe('https://example.com:8443');
      expect(uri.value()).toBe('https://user:pass@example.com:8443/a?b=1#c');
      expect(uri.toString()).toBe('https://user:pass@example.com:8443/a?b=1#c');
    });

    it('parses a documentation-style URI', () => {
      const uri = Uri.of('https://laravel.com/docs/installation');

      expect(uri.origin()).toBe('https://laravel.com');
      expect(uri.scheme()).toBe('https');
      expect(uri.user()).toBeNull();
      expect(uri.password()).toBeNull();
      expect(uri.host()).toBe('laravel.com');
      expect(uri.port()).toBeNull();
      expect(uri.path()).toBe('docs/installation');
      expect(uri.query().toArray()).toEqual({});
      expect(uri.query().value()).toBe('');
      expect(uri.query().decode()).toBe('');
      expect(uri.fragment()).toBeNull();
      expect(`${uri}`).toBe('https://laravel.com/docs/installation');
    });

    it('normalizes scheme case, host case and default ports', () => {
      expect(Uri.of('https://A.com:443/x').value()).toBe('https://a.com/x');
      expect(Uri.of('http://a.com:80').value()).toBe('http://a.com');
      expect(Uri.of('https://github.com:80/a/b#x').origin()).toBe('https://github.com:80');
      expect(Uri.of('wss://a.com:8080/socket').origin()).toBe('wss://a.com:8080');
    });

    it('preserves relative references', () => {
      const uri = Uri.of('/rel/path?a=1#frag');

      expect(uri.scheme()).toBeNull();
      expect(uri.host()).toBeNull();
      expect(uri.authority()).toBeNull();
      expect(uri.origin()).toBeNull();
      expect(uri.path()).toBe('rel/path');
      expect(uri.query().get('a')).toBe('1');
      expect(uri.fragment()).toBe('frag');
      expect(uri.value()).toBe('/rel/path?a=1#frag');

      expect(Uri.of('//cdn.example.com/lib.js').host()).toBe('cdn.example.com');
      expect(Uri.of('//cdn.example.com/lib.js').scheme()).toBeNull();
      expect(Uri.of('mailto:x@y.z').origin()).toBeNull();
      expect(Uri.of('mailto:x@y.z').path()).toBe('x@y.z');
      expect(Uri.of('file:///etc/hosts').origin()).toBeNull();
    });

    it('keeps the empty-vs-missing query and fragment distinction', () => {
      expect(Uri.of('https://a.com?').fragment()).toBeNull();
      expect(`${Uri.of('https://a.com?')}`).toBe('https://a.com?');
      expect(`${Uri.of('https://a.com')}`).toBe('https://a.com');
      expect(`${Uri.of('https://a.com#')}`).toBe('https://a.com#');
      expect(Uri.of('https://a.com#').fragment()).toBe('');
      expect(Uri.of('https://a.com?').query().value()).toBe('');
      expect(Uri.of('https://a.com').query().value()).toBe('');
      expect(Uri.of('https://a.com?').query().get('missing')).toBeNull();
    });

    it('parses authorities defensively without throwing', () => {
      // Non-numeric and out-of-range ports degrade to "no port"
      expect(Uri.of('http://a.com:abc/x').port()).toBeNull();
      expect(Uri.of('http://a.com:abc/x').host()).toBe('a.com');
      expect(Uri.of('http://a.com:99999/x').port()).toBeNull();
      expect(Uri.of('http://a.com:/x').port()).toBeNull();

      // Backslashes in the authority act as slashes
      const backslash = Uri.of('http://exa\\mple.com/a/b');

      expect(backslash.host()).toBe('exa');
      expect(backslash.path()).toBe('mple.com/a/b');
      expect(backslash.value()).toBe('http://exa/mple.com/a/b');

      // IPv6 literals keep their brackets; malformed ones collapse to no host
      expect(Uri.of('http://[::1]:8080/socket').host()).toBe('[::1]');
      expect(Uri.of('http://[::1]:8080/socket').port()).toBe(8080);
      expect(`${Uri.of('http://[::1]:8080/socket')}`).toBe('http://[::1]:8080/socket');
      expect(Uri.of('http://[not-ipv6]/x').host()).toBeNull();
      expect(Uri.of('http://[unclosed/x').host()).toBeNull();
      expect(Uri.of('http://[unclosed/x').port()).toBeNull();

      // Weird input never throws and round-trips as a usable Uri
      expect(() => Uri.of('http://@@:::///')).not.toThrow();
      expect(() => Uri.of('::::')).not.toThrow();
      expect(() => Uri.of('%')).not.toThrow();
    });

    it('treats an empty string as an empty URI', () => {
      expect(Uri.of('').isEmpty()).toBe(true);
      expect(Uri.of('   ').isEmpty()).toBe(true);
      expect(Uri.of('').isNotEmpty()).toBe(false);
      expect(Uri.of('https://laravel.com').isEmpty()).toBe(false);
      expect(Uri.of('https://laravel.com').isNotEmpty()).toBe(true);
    });

    it('accepts Uri instances, create() and from() as aliases of of()', () => {
      const original = Uri.of('https://laravel.com/docs');

      expect(Uri.of(original).value()).toBe('https://laravel.com/docs');
      expect(Uri.create('https://laravel.com/docs').value()).toBe('https://laravel.com/docs');
      expect(Uri.from('https://laravel.com/docs').value()).toBe('https://laravel.com/docs');
    });

    it('decodes the query component while leaving the rest encoded', () => {
      const uri = Uri.of('https://laravel.com/docs/11.x/routing?q=laravel%20docs#route-model-binding');

      expect(uri.value()).toBe('https://laravel.com/docs/11.x/routing?q=laravel%20docs#route-model-binding');
      expect(uri.decode()).toBe('https://laravel.com/docs/11.x/routing?q=laravel docs#route-model-binding');

      const built = Uri.of('https://laravel.com/docs/11.x/installation').withQuery({ tags: ['first', 'second'] });

      expect(built.decode()).toBe('https://laravel.com/docs/11.x/installation?tags[0]=first&tags[1]=second');
      expect(Uri.of('https://laravel.com').decode()).toBe('https://laravel.com');
    });
  });

  describe('path helpers', () => {
    it('splits the path into segments', () => {
      expect(Uri.of('https://laravel.com').pathSegments().toArray()).toEqual([]);
      expect(Uri.of('https://laravel.com/one/two/three').pathSegments().toArray()).toEqual(['one', 'two', 'three']);
      expect(Uri.of('https://laravel.com/one/two/three').pathSegments().first()).toBe('one');
      expect(Uri.of('https://laravel.com/one/two/three?foo=bar').pathSegments().count()).toBe(3);
      expect(Uri.of('https://laravel.com/one/two/three/#foo=bar').pathSegments().count()).toBe(3);
    });
  });

  describe('query parsing', () => {
    it('parses complicated query strings with PHP request-array semantics', () => {
      const uri = Uri.of(
        'https://example.com/users?key_1=value&key_2[sub_field]=value&key_3[]=value&key_4[9]=value&key_5[][][foo][9]=bar&key.6=value&flag_value'
      );
      const query = uri.query();

      expect(query.get('key_1')).toBe('value');
      expect(query.get('key_2.sub_field')).toBe('value');
      expect(query.get('key_3')).toEqual(['value']);
      expect(query.get('key_4.9')).toBe('value');
      expect(query.get('key_5.0.0.foo.9')).toBe('bar');
      expect(query.get('flag_value')).toBe('');

      // Dotted keys stay literal, exactly like league's extract
      expect(query.all()['key.6']).toBe('value');
      expect(query.get('key.6')).toBeNull();

      expect(query.decode()).toBe(
        'key_1=value&key_2[sub_field]=value&key_3[]=value&key_4[9]=value&key_5[][][foo][9]=bar&key.6=value&flag_value'
      );
    });

    it('folds repeated keys into lists', () => {
      const parsed = parseQueryString('a=1&a=2&b[x]=1&b[x]=2&c[]=1&c[]=2');

      expect(parsed).toEqual({ a: ['1', '2'], b: { x: ['1', '2'] }, c: ['1', '2'] });
    });

    it('handles plus signs and percent escapes as php urldecode does', () => {
      const parsed = parseQueryString('q=a+b&emoji=%F0%9F%98%80&raw=a%2Bb');

      expect(parsed).toEqual({ q: 'a b', emoji: '😀', raw: 'a+b' });
    });

    it('serializes nested structures PHP http_build_query style', () => {
      expect(
        buildQueryString({
          name: 'Taylor Otwell',
          role: { title: 'Developer', focus: 'PHP' },
          tags: ['person', 'employee'],
          flag: '',
        })
      ).toBe(
        'name=Taylor%20Otwell&role%5Btitle%5D=Developer&role%5Bfocus%5D=PHP&tags%5B0%5D=person&tags%5B1%5D=employee&flag='
      );
    });

    it('reads query values with dot-notation and casts', () => {
      const query = Uri.of('https://laravel.com/docs/installation?version=1').query();

      expect(query.all()).toEqual({ version: '1' });
      expect(query.get('version')).toBe('1');
      expect(query.integer('version')).toBe(1);
      expect(query.integer('nope')).toBe(0);
      expect(query.integer('nope', 7)).toBe(7);
      expect(query.has('version')).toBe(true);
      expect(query.has('nope')).toBe(false);
      expect(query.missing('nope')).toBe(true);
      expect(query.value()).toBe('version=1');
    });
  });

  describe('immutability', () => {
    it('with* methods answer new values without mutating the original', () => {
      const original = Uri.of('https://user:pass@example.com:8443/a?b=1#c');
      const changed = original
        .withScheme('http')
        .withUser('other', 'secret')
        .withHost('laravel.com')
        .withPort(8080)
        .withPath('/docs')
        .withQuery({ b: '2' })
        .withFragment('z');

      expect(changed.value()).toBe('http://other:secret@laravel.com:8080/docs?b=2#z');

      // The untouched original still reports every original component
      expect(original.scheme()).toBe('https');
      expect(original.user()).toBe('user');
      expect(original.password()).toBe('pass');
      expect(original.host()).toBe('example.com');
      expect(original.port()).toBe(8443);
      expect(original.path()).toBe('a');
      expect(original.query().value()).toBe('b=1');
      expect(original.fragment()).toBe('c');
      expect(original.value()).toBe('https://user:pass@example.com:8443/a?b=1#c');
    });

    it('withoutFragment leaves the source untouched', () => {
      const uri = Uri.of('https://laravel.com/docs/installation#introduction');
      const without = uri.withoutFragment();

      expect(without.fragment()).toBeNull();
      expect(without.value()).toBe('https://laravel.com/docs/installation');
      expect(uri.fragment()).toBe('introduction');

      expect(Uri.of('https://laravel.com/docs').withoutFragment().value()).toBe('https://laravel.com/docs');
    });

    it('builds a full URI from an empty one', () => {
      const uri = Uri.of()
        .withHost('laravel.com')
        .withScheme('https')
        .withUser('taylor', 'password')
        .withPath('/docs/installation')
        .withPort(8080)
        .withQuery({ version: 1 })
        .withFragment('hello');

      expect(`${uri}`).toBe('https://taylor:password@laravel.com:8080/docs/installation?version=1#hello');
      expect(uri.value()).toBe('https://taylor:password@laravel.com:8080/docs/installation?version=1#hello');
      expect(uri.toString()).toBe('https://taylor:password@laravel.com:8080/docs/installation?version=1#hello');
    });

    it('drops the query separator instead of emitting a bare "?"', () => {
      const uri = Uri.of('https://laravel.com');

      expect(`${uri}`).toBe('https://laravel.com');
      expect(`${uri.withQuery({})}`).toBe('https://laravel.com');
      expect(`${uri.withQuery({ a: null })}`).toBe('https://laravel.com');
    });
  });

  describe('query manipulation', () => {
    it('merges and replaces with dot-notation keys, keeping literals', () => {
      const uri = Uri.of('https://dot.test/?foo.bar=baz');

      expect(uri.withQuery({ 'foo.bar': 'zab' }).query().decode()).toBe('foo.bar=baz&foo[bar]=zab');
      expect(uri.replaceQuery({ 'foo.bar': 'zab' }).query().decode()).toBe('foo[bar]=zab');
    });

    it('treats asterisks as literal keys', () => {
      const uri = Uri.of('https://laravel.com/?role=user&tenant=10');

      expect(uri.withQuery({ '*': 'admin' }).query().all()).toEqual({ role: 'user', tenant: '10', '*': 'admin' });
      expect(Uri.of('https://laravel.com').withQuery({ '*': 'admin' }).query().all()).toEqual({ '*': 'admin' });
      expect(
        Uri.of('https://laravel.com/?filter[name]=taylor&filter[role]=user')
          .withQuery({ 'filter.*': 'masked' })
          .query()
          .all()
      ).toEqual({ filter: { name: 'taylor', role: 'user', '*': 'masked' } });
      expect(Uri.of('https://laravel.com/?role=user').withQuery({ '*': 'admin' }, false).query().all()).toEqual({
        '*': 'admin',
      });
      expect(uri.withQueryIfMissing({ '*': 'admin' }).query().all()).toEqual({
        role: 'user',
        tenant: '10',
        '*': 'admin',
      });
    });

    it('builds nested query strings and removes keys', () => {
      const uri = Uri.of('https://laravel.com')
        .withQuery({
          name: 'Taylor',
          age: 38,
          role: { title: 'Developer', focus: 'PHP' },
          tags: ['person', 'employee'],
          flag: '',
        })
        .withoutQuery('name');

      expect(uri.query().decode()).toBe(
        'age=38&role[title]=Developer&role[focus]=PHP&tags[0]=person&tags[1]=employee&flag='
      );
      expect(uri.replaceQuery({ name: 'Taylor' }).query().decode()).toBe('name=Taylor');
    });

    it('pushes onto list, scalar and missing parameters', () => {
      const uri = Uri.of('https://laravel.com?tags[]=foo');

      expect(uri.pushOntoQuery('tags', 'bar').query().all()).toEqual({ tags: ['foo', 'bar'] });
      expect(uri.pushOntoQuery('tags', ['bar', 'baz']).query().all()).toEqual({ tags: ['foo', 'bar', 'baz'] });
      expect(uri.pushOntoQuery('tags', ['bar', 'bar']).query().all()).toEqual({ tags: ['foo', 'bar'] });
      expect(uri.pushOntoQuery('names', 'Taylor').query().all()).toEqual({ tags: ['foo'], names: ['Taylor'] });

      const scalar = Uri.of('https://laravel.com?tag=foo');

      expect(scalar.pushOntoQuery('tag', 'bar').query().all()).toEqual({ tag: ['foo', 'bar'] });
    });

    it('adds only missing parameters with withQueryIfMissing', () => {
      let uri = Uri.of('https://laravel.com?existing=value').withQueryIfMissing({
        new: 'parameter',
        existing: 'new_value',
      });

      expect(uri.query().decode()).toBe('existing=value&new=parameter');

      uri = Uri.of('https://laravel.com').withQueryIfMissing({
        name: 'Taylor',
        role: { title: 'Developer', focus: 'PHP' },
        tags: ['person', 'employee'],
      });

      expect(uri.query().decode()).toBe(
        'name=Taylor&role[title]=Developer&role[focus]=PHP&tags[0]=person&tags[1]=employee'
      );

      uri = Uri.of('https://laravel.com?name=Taylor&tags[0]=person').withQueryIfMissing({
        name: 'Changed',
        age: 38,
        tags: ['should', 'not', 'change'],
      });

      expect(uri.query().decode()).toBe('name=Taylor&tags[0]=person&age=38');
      expect(uri.query().all()).toEqual({ name: 'Taylor', tags: ['person'], age: '38' });

      uri = Uri.of('https://laravel.com?user[name]=Taylor').withQueryIfMissing({
        user: { name: 'Should Not Change', age: 38 },
        settings: { theme: 'dark' },
      });

      expect(uri.query().all()).toEqual({ user: { name: 'Taylor' }, settings: { theme: 'dark' } });
    });

    it('removes dot-notation keys with withoutQuery', () => {
      const uri = Uri.of('https://laravel.com?filter[name]=taylor&filter[role]=user&page=2').withoutQuery(
        'filter.role'
      );

      expect(uri.query().all()).toEqual({ filter: { name: 'taylor' }, page: '2' });
    });

    it('binds UrlRoutable-style values by route key', () => {
      const model = { getRouteKey: () => 42 };

      expect(Uri.of('https://laravel.com').withQuery({ post: model }).query().integer('post')).toBe(42);
    });

    it('keeps the raw query string byte-for-byte', () => {
      const raw = 'expires=1780000000&signature=abc-_123%2B-';

      expect(Uri.of(`https://laravel.com/inbox/1?${raw}`).query().value()).toBe(raw);
    });
  });

  describe('matching', () => {
    it('is() matches wildcard patterns against the path and full value', () => {
      const uri = Uri.of('https://laravel.com/docs/installation?lang=php');

      expect(uri.is('docs/*')).toBe(true);
      expect(uri.is('docs/installation')).toBe(true);
      expect(uri.is('https://laravel.com/docs/*')).toBe(true);
      expect(uri.is('blog/*')).toBe(false);
      expect(uri.is(['blog/*', 'docs/*'])).toBe(true);
    });

    it('matches() compares normalized URIs', () => {
      const uri = Uri.of('https://laravel.com/docs');

      expect(uri.matches('https://laravel.com/docs')).toBe(true);
      expect(uri.matches('HTTPS://Laravel.com:443/docs')).toBe(true);
      expect(uri.matches(Uri.of('https://laravel.com/docs'))).toBe(true);
      expect(uri.matches('https://laravel.com/docs/')).toBe(false);
      expect(uri.matches('https://laravel.com/blog')).toBe(false);
    });
  });

  describe('serialization', () => {
    it('stringifies, htmlifies and JSON-serializes to the URL', () => {
      const uri = Uri.of('https://laravel.com/docs/installation?version=1#hello');

      expect(uri.toHtml()).toBe('https://laravel.com/docs/installation?version=1#hello');
      expect(`${uri.toStringable()}`).toBe(uri.value());
      expect(uri.toJSON()).toBe(uri.value());
      expect(uri.jsonSerialize()).toBe(uri.value());
      expect(JSON.stringify({ uri })).toBe('{"uri":"https://laravel.com/docs/installation?version=1#hello"}');
    });

    it('answers a redirect response', () => {
      const response = Uri.of('https://laravel.com/docs').redirect(301);

      expect(response.status).toBe(301);
      expect(response.headers.Location).toBe('https://laravel.com/docs');
    });
  });

  describe('macros and conditions', () => {
    it('supports macros', () => {
      Uri.macro('secure', function (this: Uri) {
        return this.withScheme('https');
      });

      expect(Uri.hasMacro('secure')).toBe(true);
      expect((Uri.of('http://laravel.com/') as any).secure().value()).toBe('https://laravel.com/');
    });

    it('supports when/unless', () => {
      const uri = Uri.of('https://laravel.com/docs');

      expect((uri.when(true, (self: Uri) => self.withFragment('on')) as Uri).fragment()).toBe('on');
      expect((uri.when(false, (self: Uri) => self.withFragment('on')) as Uri).fragment()).toBeNull();
      expect((uri.unless(false, (self: Uri) => self.withQuery({ a: 1 })) as Uri).query().get('a')).toBe('1');
    });
  });

  describe('url generator statics', () => {
    function fakeGenerator() {
      return {
        to: (path: string) => `https://laravel.com/to/${path}`,
        route: (name: string) => `https://laravel.com/route/${name}`,
        signedRoute: (name: string) => `https://laravel.com/signed/${name}`,
        temporarySignedRoute: (name: string) => `https://laravel.com/temporary/${name}`,
        action: (action: any) => `https://laravel.com/action/${String(action)}`,
      };
    }

    it('routes through the configured URL generator', () => {
      Uri.setUrlGeneratorResolver(() => fakeGenerator());

      expect(Uri.to('welcome').value()).toBe('https://laravel.com/to/welcome');
      expect(Uri.route('posts.show', { post: 1 }).value()).toBe('https://laravel.com/route/posts.show');
      expect(Uri.signedRoute('unsubscribe', { user: 1 }).value()).toBe('https://laravel.com/signed/unsubscribe');
      expect(Uri.temporarySignedRoute('invite', 123).value()).toBe('https://laravel.com/signed/invite');
      expect(Uri.action('HomeController@index').value()).toBe('https://laravel.com/action/HomeController@index');
    });

    it('throws a clear error when no generator is bound', () => {
      expect(() => Uri.to('welcome')).toThrow(/URL generator/);
    });
  });
});
