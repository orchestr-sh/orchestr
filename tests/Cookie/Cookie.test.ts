/**
 * Cookie value object and serialisation
 *
 * The cookie model: session cookies versus timed ones, Laravel's 400-day
 * "forever", the clearing shape `expired()` produces, and the single
 * Set-Cookie rendering every subsystem shares - including the raw and
 * percent-encoded spellings of a value.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Cookie, FOREVER_MINUTES, normaliseSameSite } from '@/Cookie/Cookie';
import { serializeCookie, serializeCookies } from '@/Cookie/serialize';
import { freezeTime, travelBack, travelTo } from '@/Testing/Clock';

afterEach(() => {
  travelBack();
});

describe('Cookie', () => {
  describe('create()', () => {
    it('builds a session cookie when no lifetime is given', () => {
      const cookie = Cookie.create('theme', 'dark');

      expect(cookie.expires).toBeUndefined();
      expect(cookie.maxAge).toBeUndefined();
      expect(cookie.isSessionCookie()).toBe(true);
      expect(cookie.isExpired()).toBe(false);
      expect(serializeCookie(cookie)).toBe('theme=dark; Path=/; HttpOnly');
    });

    it('times a cookie out at the given minutes', () => {
      travelTo('2026-06-01T12:00:00.000Z');
      freezeTime();

      const cookie = Cookie.create('theme', 'dark', 60);

      expect(cookie.maxAge).toBe(3600);
      expect(cookie.expires!.toISOString()).toBe('2026-06-01T13:00:00.000Z');
      expect(cookie.isExpired(new Date('2026-06-01T12:30:00.000Z'))).toBe(false);
      expect(cookie.isExpired(new Date('2026-06-01T14:00:00.000Z'))).toBe(true);
    });

    it('treats a negative lifetime as already expired', () => {
      travelTo('2026-06-01T12:00:00.000Z');
      freezeTime();

      const cookie = Cookie.create('theme', 'dark', -60);

      // Max-Age never goes backwards: 0 is how a client is told to drop it
      expect(cookie.maxAge).toBe(0);
      expect(cookie.expires!.getTime()).toBeLessThan(Date.now());
    });

    it('defaults the factory to an HttpOnly cookie at the root path', () => {
      const cookie = Cookie.create('sid', 'abc');

      expect(cookie.httpOnly).toBe(true);
      expect(cookie.path).toBe('/');
      expect(cookie.domain).toBeUndefined();
      expect(cookie.raw).toBe(false);
    });

    it('honours every attribute it is given', () => {
      travelTo('2026-06-01T12:00:00.000Z');
      freezeTime();

      const cookie = Cookie.create('sid', 'abc', 120, '/admin', 'example.test', true, false, false, 'Strict');

      expect(serializeCookie(cookie)).toBe(
        'sid=abc; Max-Age=7200; Domain=example.test; Path=/admin; ' +
          'Expires=Mon, 01 Jun 2026 14:00:00 GMT; Secure; SameSite=Strict'
      );
    });
  });

  describe('forever()', () => {
    it('lasts 400 days', () => {
      travelTo('2026-06-01T12:00:00.000Z');
      freezeTime();

      const cookie = Cookie.forever('invite', 'abc123');

      expect(FOREVER_MINUTES).toBe(576000);
      expect(cookie.maxAge).toBe(400 * 24 * 60 * 60);
      expect(cookie.expires!.getTime() - Date.now()).toBe(400 * 24 * 60 * 60 * 1000);
      expect(cookie.isExpired()).toBe(false);
    });
  });

  describe('expired()', () => {
    it('clears the cookie with Max-Age=0 and a past Expires date', () => {
      const cookie = Cookie.expired('theme');

      expect(cookie.value).toBe('');
      expect(cookie.maxAge).toBe(0);
      expect(cookie.expires).toEqual(new Date(0));
      expect(cookie.isExpired()).toBe(true);
      expect(serializeCookie(cookie)).toBe(
        'theme=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly'
      );
    });
  });

  describe('sameSite', () => {
    it('forces Secure on a SameSite=None cookie', () => {
      const cookie = new Cookie('embed', '1', { sameSite: 'None' });

      expect(cookie.secure).toBe(true);
      expect(serializeCookie(cookie)).toContain('SameSite=None');
      expect(serializeCookie(cookie)).toContain('Secure');
    });

    it('accepts any capitalisation and drops unknown policies', () => {
      expect(normaliseSameSite('lax')).toBe('Lax');
      expect(normaliseSameSite('NONE')).toBe('None');
      expect(normaliseSameSite('Strict')).toBe('Strict');
      expect(normaliseSameSite('maybe')).toBeUndefined();
      expect(normaliseSameSite('')).toBeUndefined();
      expect(normaliseSameSite(null)).toBeUndefined();
      expect(normaliseSameSite(undefined)).toBeUndefined();

      expect(new Cookie('a', 'b', { sameSite: 'maybe' as never }).sameSite).toBeUndefined();
    });
  });

  describe('with() / toOptions()', () => {
    it('copies the cookie with the given attributes replaced', () => {
      const cookie = Cookie.create('theme', 'dark', 60, '/');
      const scoped = cookie.with({ path: '/admin', httpOnly: false });

      expect(scoped).not.toBe(cookie);
      expect(scoped.name).toBe('theme');
      expect(scoped.value).toBe('dark');
      expect(scoped.path).toBe('/admin');
      expect(scoped.httpOnly).toBe(false);
      expect(scoped.maxAge).toBe(cookie.maxAge);
    });

    it('round-trips through the option bag a response takes', () => {
      const cookie = Cookie.create('sid', 'abc', 30, '/api', 'example.test', true, true, false, 'Lax');

      expect(new Cookie(cookie.name, cookie.value, cookie.toOptions()).toString()).toBe(cookie.toString());
    });
  });

  describe('sameTarget()', () => {
    it('matches on name, path and domain', () => {
      const cookie = Cookie.create('sid', 'a', 0, '/admin');

      expect(cookie.sameTarget(Cookie.create('sid', 'b', 0, '/admin'))).toBe(true);
      expect(cookie.sameTarget(Cookie.create('sid', 'b', 0, '/api'))).toBe(false);
      expect(cookie.sameTarget(Cookie.create('other', 'b', 0, '/admin'))).toBe(false);
      expect(cookie.sameTarget(Cookie.create('sid', 'b', 0, '/admin', 'example.test'))).toBe(false);
    });
  });
});

describe('serializeCookie', () => {
  it('percent-encodes special characters in the name and the value', () => {
    const cookie = new Cookie('user pref', 'a b;c="x"');

    expect(serializeCookie(cookie)).toBe('user%20pref=a%20b%3Bc%3D%22x%22; Path=/');
  });

  it('writes a raw value verbatim', () => {
    const cookie = new Cookie('token', 'plain|value', { raw: true });

    expect(serializeCookie(cookie)).toBe('token=plain|value; Path=/');
  });

  it('omits attributes that were not asked for', () => {
    expect(serializeCookie(new Cookie('a', 'b'))).toBe('a=b; Path=/');
    expect(serializeCookie(new Cookie('a', 'b', { path: '' }))).toBe('a=b');
  });

  it('writes an empty value for a cookie without one', () => {
    expect(serializeCookie(new Cookie('cleared'))).toBe('cleared=; Path=/');
    expect(serializeCookie(new Cookie('cleared', null))).toBe('cleared=; Path=/');
  });

  it('keeps the attributes of a directly written response cookie', () => {
    const cookie = new Cookie('sid', 'abc', {
      maxAge: 60,
      domain: 'example.com',
      path: '/api',
      expires: new Date('2026-06-01T12:01:00.000Z'),
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
    });

    expect(serializeCookie(cookie)).toBe(
      'sid=abc; Max-Age=60; Domain=example.com; Path=/api; ' +
        'Expires=Mon, 01 Jun 2026 12:01:00 GMT; HttpOnly; Secure; SameSite=Strict'
    );
  });

  it('renders a list of cookies as separate Set-Cookie values', () => {
    const headers = serializeCookies([new Cookie('a', '1'), Cookie.create('b', '2', 60), Cookie.expired('c')]);

    expect(headers).toHaveLength(3);
    expect(headers[0]).toBe('a=1; Path=/');
    expect(headers[1]).toContain('b=2');
    expect(headers[1]).toContain('HttpOnly');
    expect(headers[2]).toContain('Max-Age=0');
  });

  it('is what Cookie::toString() renders', () => {
    const cookie = Cookie.create('theme', 'dark', 5);

    expect(`${cookie}`).toBe(serializeCookie(cookie));
    expect(cookie.toString()).toBe(serializeCookie(cookie));
  });
});
