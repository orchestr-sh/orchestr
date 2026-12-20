/**
 * CookieJar
 *
 * The queue Laravel's controllers, guards and middleware write into: cookies
 * built from the jar's defaults, parked by name *and* path, replaced when the
 * same target is queued twice, taken back out again, and emptied once a
 * response has taken them.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Cookie } from '@/Cookie/Cookie';
import { CookieJar, COOKIE_DEFAULTS } from '@/Cookie/CookieJar';
import { freezeTime, travelBack, travelTo } from '@/Testing/Clock';

describe('CookieJar', () => {
  let jar: CookieJar;

  beforeEach(() => {
    jar = new CookieJar();
  });

  afterEach(() => {
    travelBack();
  });

  describe('defaults', () => {
    it('ships a root path and the Lax policy', () => {
      expect(COOKIE_DEFAULTS).toEqual({ path: '/', same_site: 'Lax' });

      const cookie = jar.make('theme', 'dark');

      expect(cookie.path).toBe('/');
      expect(cookie.sameSite).toBe('Lax');
      expect(cookie.httpOnly).toBe(true);
      expect(cookie.domain).toBeUndefined();
      expect(cookie.secure).toBeUndefined();
    });

    it('takes its defaults from the configuration it is built with', () => {
      const configured = new CookieJar({
        path: '/admin',
        domain: 'example.test',
        secure: true,
        same_site: 'Strict',
      });

      const cookie = configured.make('panel', 'yes');

      expect(cookie.path).toBe('/admin');
      expect(cookie.domain).toBe('example.test');
      expect(cookie.secure).toBe(true);
      expect(cookie.sameSite).toBe('Strict');
    });

    it('lets an explicit attribute win over the default', () => {
      const configured = new CookieJar({ path: '/admin', same_site: 'Strict' });

      expect(configured.make('a', 'b', 0, '/').path).toBe('/');
      expect(configured.make('a', 'b', 0, undefined, undefined, undefined, true, false, 'Lax').sameSite).toBe('Lax');
    });

    it('keeps a stated Secure of false instead of inheriting the default', () => {
      const configured = new CookieJar({ secure: true });

      expect(configured.make('a', 'b', 0, '/', null, false).secure).toBe(false);
    });

    it('reconfigures the defaults through setDefaultPathAndDomain', () => {
      jar.setDefaultPathAndDomain('/shop', 'orchestr.test', true, 'None');

      const cookie = jar.make('cart', '3');

      expect(cookie.path).toBe('/shop');
      expect(cookie.domain).toBe('orchestr.test');
      // SameSite=None only travels over HTTPS, so Secure comes with it
      expect(cookie.sameSite).toBe('None');
      expect(cookie.secure).toBe(true);

      expect(jar.getConfig()).toEqual({ path: '/shop', domain: 'orchestr.test', secure: true, same_site: 'None' });
    });
  });

  describe('factories', () => {
    it('make() builds a session cookie for zero minutes', () => {
      const cookie = jar.make('sid', 'abc');

      expect(cookie.isSessionCookie()).toBe(true);
      expect(cookie.toString()).toBe('sid=abc; Path=/; HttpOnly; SameSite=Lax');
    });

    it('make() counts a lifetime in minutes', () => {
      travelTo('2026-06-01T12:00:00.000Z');
      freezeTime();

      const cookie = jar.make('sid', 'abc', 90);

      expect(cookie.maxAge).toBe(5400);
      expect(cookie.expires!.toISOString()).toBe('2026-06-01T13:30:00.000Z');
    });

    it('forever() builds a 400-day cookie', () => {
      travelTo('2026-06-01T12:00:00.000Z');
      freezeTime();

      const cookie = jar.forever('invite', 'abc');

      expect(cookie.maxAge).toBe(400 * 24 * 60 * 60);
      expect(cookie.expires!.getTime() - Date.now()).toBe(400 * 24 * 60 * 60 * 1000);
    });

    it('forget() builds a cookie that clears the named one', () => {
      const cookie = jar.forget('sid');

      expect(cookie.value).toBe('');
      expect(cookie.maxAge).toBe(0);
      expect(cookie.isExpired()).toBe(true);
      expect(cookie.toString()).toBe(
        'sid=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax'
      );
    });

    it('preserves raw cookies through the factories', () => {
      expect(jar.make('payload', 'a|b', 0, '/', null, null, true, true).raw).toBe(true);
      expect(jar.make('payload', 'a|b', 0, '/', null, null, true, true).toString()).toContain('payload=a|b;');
    });
  });

  describe('queue()', () => {
    it('parks a cookie for the next response', () => {
      jar.queue('theme', 'dark', 60);

      expect(jar.hasQueued('theme')).toBe(true);
      expect(jar.queued('theme')!.value).toBe('dark');
      expect(jar.getQueuedCookies()).toHaveLength(1);
      expect(jar.getQueuedCookies()[0].maxAge).toBe(3600);
    });

    it('accepts an already-built cookie with every attribute intact', () => {
      travelTo('2026-06-01T12:00:00.000Z');
      freezeTime();

      const built = Cookie.create('sid', 'abc', 60, '/api', 'example.test', true, false, true, 'Strict');
      jar.queue(built);

      const queued = jar.queued('sid', null, '/api')!;

      expect(queued).toBe(built);
      expect(queued.toString()).toBe(built.toString());
      expect(queued.httpOnly).toBe(false);
      expect(queued.raw).toBe(true);
    });

    it('keeps cookies queued under different paths apart', () => {
      jar.queue('session', 'admin', 0, '/admin');
      jar.queue('session', 'api', 0, '/api');

      const queued = jar.getQueuedCookies();

      expect(queued.map((cookie) => cookie.path)).toEqual(['/admin', '/api']);
      expect(queued.map((cookie) => cookie.value)).toEqual(['admin', 'api']);
      expect(jar.queued('session', null, '/admin')!.value).toBe('admin');
      expect(jar.queued('session', null, '/api')!.value).toBe('api');
    });

    it('replaces a cookie queued twice for the same name and path', () => {
      jar.queue('theme', 'dark', 0, '/');
      jar.queue('theme', 'light', 60, '/');

      const queued = jar.getQueuedCookies();

      expect(queued).toHaveLength(1);
      expect(queued[0].value).toBe('light');
      expect(queued[0].maxAge).toBe(3600);
    });

    it('answers with the last queued path when no path is given', () => {
      jar.queue('session', 'first', 0, '/admin');
      jar.queue('session', 'last', 0, '/api');

      expect(jar.queued('session')!.path).toBe('/api');
    });

    it('hands back the default for a cookie that is not queued', () => {
      const fallback = Cookie.create('fallback', 'yes');

      expect(jar.queued('missing')).toBeNull();
      expect(jar.queued('missing', fallback)).toBe(fallback);
      expect(jar.queued('missing', null, '/admin')).toBeNull();
      expect(jar.hasQueued('missing')).toBe(false);
      expect(jar.hasQueued('missing', '/admin')).toBe(false);
    });

    it('queues an expiring cookie through expire()', () => {
      jar.queue('theme', 'dark', 60, '/shop');
      jar.expire('theme', '/shop');

      const queued = jar.queued('theme', null, '/shop')!;

      expect(queued.value).toBe('');
      expect(queued.maxAge).toBe(0);
      expect(queued.expires).toEqual(new Date(0));
      expect(queued.path).toBe('/shop');
      expect(jar.hasQueued('theme', '/shop')).toBe(true);
    });
  });

  describe('unqueue()', () => {
    it('drops one path and keeps the others', () => {
      jar.queue('session', 'admin', 0, '/admin');
      jar.queue('session', 'api', 0, '/api');

      jar.unqueue('session', '/admin');

      expect(jar.hasQueued('session', '/admin')).toBe(false);
      expect(jar.getQueuedCookies().map((cookie) => cookie.path)).toEqual(['/api']);
    });

    it('drops every path for a name when none is given', () => {
      jar.queue('session', 'admin', 0, '/admin');
      jar.queue('session', 'api', 0, '/api');
      jar.queue('theme', 'dark');

      jar.unqueue('session');

      expect(jar.hasQueued('session')).toBe(false);
      expect(jar.getQueuedCookies().map((cookie) => cookie.name)).toEqual(['theme']);
    });

    it('is harmless for a cookie that was never queued', () => {
      expect(() => jar.unqueue('missing')).not.toThrow();
      expect(() => jar.unqueue('missing', '/admin')).not.toThrow();
      expect(jar.getQueuedCookies()).toEqual([]);
    });
  });

  describe('flushQueuedCookies()', () => {
    it('empties the queue and hands back the jar', () => {
      jar.queue('theme', 'dark');

      expect(jar.flushQueuedCookies()).toBe(jar);
      expect(jar.getQueuedCookies()).toEqual([]);
      expect(jar.hasQueued('theme')).toBe(false);
    });

    it('starts fresh: a queue built after a flush is independent', () => {
      jar.queue('first', '1');
      jar.flushQueuedCookies();
      jar.queue('second', '2');

      expect(jar.getQueuedCookies().map((cookie) => cookie.name)).toEqual(['second']);
    });
  });
});
