import { ServerResponse, IncomingMessage } from 'http';
import { Socket } from 'net';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Cookie } from '@/Cookie/Cookie';
import { Response } from '@/Routing/Response';

function createMockServerResponse(): ServerResponse {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  const res = new ServerResponse(req);
  res.end = vi.fn() as any;
  res.setHeader = vi.fn() as any;
  return res;
}

describe('Response', () => {
  let raw: ServerResponse;
  let response: Response;

  beforeEach(() => {
    raw = createMockServerResponse();
    response = new Response(raw);
  });

  /**
   * A double that stores what it was given, so a header written straight onto
   * the transport is still visible to the response's own cookie pass
   */
  function recordingResponse(): { raw: ServerResponse; written: Record<string, any> } {
    const target = createMockServerResponse();
    const written: Record<string, any> = {};

    target.setHeader = ((name: string, value: any) => {
      written[name.toLowerCase()] = value;
    }) as any;
    target.getHeader = ((name: string) => written[name.toLowerCase()]) as any;

    return { raw: target, written };
  }

  describe('status()', () => {
    it('sets status code', () => {
      response.status(404);
      response.send('Not Found');
      expect(raw.statusCode).toBe(404);
    });

    it('returns the response for chaining', () => {
      expect(response.status(200)).toBe(response);
    });
  });

  describe('header()', () => {
    it('sets a response header', () => {
      response.header('X-Custom', 'value');
      response.send('test');
      expect(raw.setHeader).toHaveBeenCalledWith('X-Custom', 'value');
    });

    it('returns the response for chaining', () => {
      expect(response.header('X-Test', 'val')).toBe(response);
    });
  });

  describe('headers()', () => {
    it('sets multiple headers', () => {
      response.headers({ 'X-A': '1', 'X-B': '2' });
      response.send('test');
      expect(raw.setHeader).toHaveBeenCalledWith('X-A', '1');
      expect(raw.setHeader).toHaveBeenCalledWith('X-B', '2');
    });
  });

  describe('send()', () => {
    it('sends string data', () => {
      response.send('Hello');
      expect(raw.end).toHaveBeenCalledWith('Hello');
      expect(response.finished).toBe(true);
    });

    it('sends null data', () => {
      response.send(null);
      expect(raw.end).toHaveBeenCalledWith();
    });

    it('sends numeric data as string', () => {
      response.send(42);
      expect(raw.end).toHaveBeenCalledWith('42');
    });

    it('does not send twice', () => {
      response.send('first');
      response.send('second');
      expect(raw.end).toHaveBeenCalledTimes(1);
    });
  });

  describe('json()', () => {
    it('sends JSON response', () => {
      response.json({ key: 'value' });
      expect(raw.setHeader).toHaveBeenCalledWith('Content-Type', 'application/json');
      expect(raw.end).toHaveBeenCalledWith(JSON.stringify({ key: 'value' }));
      expect(response.finished).toBe(true);
    });

    it('sets custom status code', () => {
      response.json({ error: 'Not Found' }, 404);
      expect(raw.statusCode).toBe(404);
    });

    it('does not send twice', () => {
      response.json({ a: 1 });
      response.json({ b: 2 });
      expect(raw.end).toHaveBeenCalledTimes(1);
    });
  });

  describe('redirect()', () => {
    it('sends redirect response', () => {
      response.redirect('/new-location');
      expect(raw.statusCode).toBe(302);
      expect(raw.setHeader).toHaveBeenCalledWith('Location', '/new-location');
      expect(raw.end).toHaveBeenCalled();
      expect(response.finished).toBe(true);
    });

    it('accepts custom status code', () => {
      response.redirect('/permanent', 301);
      expect(raw.statusCode).toBe(301);
    });
  });

  describe('download()', () => {
    it('sends download response', () => {
      response.download(Buffer.from('file content'), 'test.txt');
      expect(raw.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="test.txt"');
      expect(raw.setHeader).toHaveBeenCalledWith('Content-Type', 'application/octet-stream');
    });
  });

  describe('cookie()', () => {
    it('sets cookies on the response', () => {
      response.cookie('session', 'abc123', { httpOnly: true, secure: true });
      response.send('ok');
      expect(raw.setHeader).toHaveBeenCalledWith(
        'Set-Cookie',
        expect.arrayContaining([expect.stringContaining('session=abc123')])
      );
    });

    it('serializes cookie with options', () => {
      response.cookie('token', 'xyz', {
        maxAge: 3600,
        domain: 'example.com',
        path: '/api',
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
      });
      response.send('ok');

      const setCookieCall = (raw.setHeader as any).mock.calls.find((c: any) => c[0] === 'Set-Cookie');
      const cookieStr = setCookieCall[1][0];
      expect(cookieStr).toContain('Max-Age=3600');
      expect(cookieStr).toContain('Domain=example.com');
      expect(cookieStr).toContain('Path=/api');
      expect(cookieStr).toContain('HttpOnly');
      expect(cookieStr).toContain('Secure');
      expect(cookieStr).toContain('SameSite=Strict');
    });

    it('uses default path=/ when no path specified', () => {
      response.cookie('name', 'value');
      response.send('ok');
      const setCookieCall = (raw.setHeader as any).mock.calls.find((c: any) => c[0] === 'Set-Cookie');
      const cookieStr = setCookieCall[1][0];
      expect(cookieStr).toContain('Path=/');
    });

    it('writes each cookie as its own Set-Cookie value', () => {
      response.cookie('first', '1');
      response.cookie('second', '2');
      response.send('ok');

      const setCookieCall = (raw.setHeader as any).mock.calls.find((c: any) => c[0] === 'Set-Cookie');

      expect(setCookieCall[1]).toEqual(['first=1; Path=/', 'second=2; Path=/']);
    });

    it('writes Max-Age=0 so an expiring cookie is really cleared', () => {
      response.cookie('theme', '', { maxAge: 0, expires: new Date(0) });
      response.send('ok');

      const setCookieCall = (raw.setHeader as any).mock.calls.find((c: any) => c[0] === 'Set-Cookie');

      expect(setCookieCall[1][0]).toContain('Max-Age=0');
      expect(setCookieCall[1][0]).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    });

    it('percent-encodes special characters and leaves raw values alone', () => {
      response.cookie('user pref', 'a b;c');
      response.cookie('raw', 'a b;c', { raw: true });
      response.send('ok');

      const setCookieCall = (raw.setHeader as any).mock.calls.find((c: any) => c[0] === 'Set-Cookie');

      expect(setCookieCall[1][0]).toBe('user%20pref=a%20b%3Bc; Path=/');
      expect(setCookieCall[1][1]).toBe('raw=a b;c; Path=/');
    });

    it('accepts a Cookie instance and serializes it like a jar cookie', () => {
      response.cookie(Cookie.create('jar', 'dark', 60, '/', undefined, undefined, true, false, 'Lax'));
      response.cookie('direct', 'dark', { maxAge: 3600, httpOnly: true, sameSite: 'Lax' });
      response.send('ok');

      const setCookieCall = (raw.setHeader as any).mock.calls.find((c: any) => c[0] === 'Set-Cookie');
      const [jarCookie, direct] = setCookieCall[1];

      expect(direct).toBe('direct=dark; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax');

      // The jar's cookie spells every attribute the same way, adding the
      // absolute expiry Laravel's factory derives from the lifetime
      expect(jarCookie.replace(/; Expires=[^;]+/, '')).toBe(direct.replace('direct=', 'jar='));
      expect(jarCookie).toContain('Expires=');
    });

    it('replaces a cookie written twice for the same name, path and domain', () => {
      response.cookie('theme', 'dark', { path: '/admin' });
      response.cookie('theme', 'light', { path: '/admin' });
      response.cookie('theme', 'api', { path: '/api' });
      response.send('ok');

      const setCookieCall = (raw.setHeader as any).mock.calls.find((c: any) => c[0] === 'Set-Cookie');

      expect(setCookieCall[1]).toEqual(['theme=light; Path=/admin', 'theme=api; Path=/api']);
    });

    it('keeps Set-Cookie values the transport already carries', () => {
      const { raw: target, written } = recordingResponse();
      target.setHeader('Set-Cookie', ['earlier=1; Path=/']);

      const recording = new Response(target);
      recording.cookie('later', '2');
      recording.send('ok');

      expect(written['set-cookie']).toEqual(['earlier=1; Path=/', 'later=2; Path=/']);
    });
  });
});
