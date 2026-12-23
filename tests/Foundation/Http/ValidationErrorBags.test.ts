/**
 * Error-bag integration: Validator exposes a MessageBag, ValidationException
 * carries the bag and its error-bag name, the exception handler keeps the
 * documented 422 JSON shape, and web failures flash the ViewErrorBag plus
 * old input through the session for exactly the next request.
 */

import { createRawRequest, cookieValue, handle } from '@tests/Session/support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ValidationRules } from '@/Foundation/Http/Validator';
import { Application } from '@/Foundation/Application';
import { Handler } from '@/Foundation/Exceptions/Handler';
import { FormRequest } from '@/Foundation/Http/FormRequest';
import { Kernel } from '@/Foundation/Http/Kernel';
import { ValidationException } from '@/Foundation/Http/ValidationException';
import { Validator } from '@/Foundation/Http/Validator';
import { Request } from '@/Routing/Request';
import { Router } from '@/Routing/Router';
import { makeStartSession } from '@/Session/Middleware/StartSession';
import { SessionManager } from '@/Session/SessionManager';
import { ArraySessionStore } from '@/Session/Stores/ArraySessionStore';
import { errors as errorsHelper, old, setGlobalApp } from '@/Support/helpers';
import { MessageBag } from '@/Support/MessageBag';
import { ViewErrorBag } from '@/Support/ViewErrorBag';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

class StoreUserRequest extends FormRequest {
  protected rules(): ValidationRules {
    return { email: 'required|email', password: 'required|min:8' };
  }
}

class RegisterRequest extends FormRequest {
  protected errorBag = 'register';

  protected rules(): ValidationRules {
    return { username: 'required' };
  }
}

async function failedValidator(rules: ValidationRules = { email: 'required' }): Promise<Validator> {
  const validator = new Validator({}, rules);
  await validator.validate();

  return validator;
}

// ---------------------------------------------------------------------------

describe('error bags in validation and exception handling', () => {
  describe('Validator', () => {
    it('exposes errors() as a MessageBag', async () => {
      const validator = await failedValidator({ email: 'required', name: 'required' });

      expect(validator.errors()).toBeInstanceOf(MessageBag);
      expect(validator.errors().get('email')).toHaveLength(1);
      expect(validator.errors().first('name')).toContain('name');
    });

    it('answers wildcard keys against concrete expanded errors', async () => {
      const validator = new Validator({ items: [{ name: '' }, { name: 'ok' }] }, { 'items.*.name': 'required' });
      await validator.validate();

      expect(validator.errors().keys()).toEqual(['items.0.name']);
      expect(validator.errors().has('items.*.name')).toBe(true);

      const all = new Validator({ items: [{}, {}] }, { 'items.*.name': 'required' });
      await all.validate();

      expect(Object.keys(all.errors().get('items.*.name'))).toEqual(['items.0.name', 'items.1.name']);
      expect(all.errors().first('items.*.name')).toContain('items.0.name');
    });

    it('collects multiple messages per key and keeps insertion order', async () => {
      const validator = new Validator({ email: 'ab' }, { email: 'email|min:3' });
      await validator.validate();

      expect(validator.errors().get('email')).toHaveLength(2);
      expect(validator.errors().count()).toBe(2);
      expect(validator.errors().keys()).toEqual(['email']);
    });

    it('lets after() hooks add through errors()->add()', async () => {
      const validator = new Validator({ coupon: 'expired' }, { coupon: 'string' });
      validator.after((each) => {
        if (each.validated().coupon === 'expired') {
          each.errors().add('coupon', 'This coupon has expired.');
        }
      });
      await validator.validate();

      expect(validator.errors().get('coupon')).toContain('This coupon has expired.');
    });

    it('re-validates into a fresh bag', async () => {
      const validator = await failedValidator();

      expect(validator.errors().any()).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 0));
      validator.errors().add('later', 'manual');
      await validator.validate();

      expect(validator.errors().has('later')).toBe(false);
    });

    it('keeps fails/passes/first consistent with the bag', async () => {
      const failed = await failedValidator();
      const passed = new Validator({ email: 'a@b.co' }, { email: 'required' });
      await passed.validate();

      expect(failed.fails()).toBe(true);
      expect(failed.passes()).toBe(false);
      expect(failed.first('email')).toBe(failed.errors().first('email'));
      expect(passed.fails()).toBe(false);
      expect(passed.errors().isEmpty()).toBe(true);
    });
  });

  describe('ValidationException', () => {
    it('exposes the validator bag', async () => {
      const exception = new ValidationException(await failedValidator());

      expect(exception.errors()).toBeInstanceOf(MessageBag);
      expect(exception.errors().get('email')).toHaveLength(1);
    });

    it('defaults to the default error bag and supports selection', async () => {
      const exception = new ValidationException(await failedValidator());

      expect(exception.getErrorBag()).toBe('default');
      expect(exception.setErrorBag('register')).toBe(exception);
      expect(exception.getErrorBag()).toBe('register');

      const viaCtor = new ValidationException(await failedValidator(), undefined, 'checkout');
      expect(viaCtor.getErrorBag()).toBe('checkout');
    });

    it('builds from plain messages with withMessages', () => {
      const exception = ValidationException.withMessages({
        email: ['taken', 'invalid'],
        name: 'required',
      });

      expect(exception.getStatus()).toBe(422);
      expect(exception.errors().getMessages()).toEqual({ email: ['taken', 'invalid'], name: ['required'] });
    });

    it('keeps the 422 status and setStatus override', async () => {
      const exception = new ValidationException(await failedValidator());

      expect(exception.getStatus()).toBe(422);
      exception.setStatus(400);
      expect(exception.getStatus()).toBe(400);
    });
  });

  describe('API error shape', () => {
    let app: Application;

    beforeEach(() => {
      app = new Application('/test');
    });

    it('renders { message, errors } with the bag as a plain record', async () => {
      const handler = new Handler(app);
      const request = new Request(createRawRequest('POST', '/users', { headers: { accept: 'application/json' } }));

      const response = handler.render(request, new ValidationException(await failedValidator({ email: 'required' })));

      const body = (response as any).body ?? (response as any).data;
      expect((response as any).status).toBe(422);
      expect(body.message).toBe('The given data was invalid.');
      expect(body.errors).toEqual({ email: ['The email field is required.'] });
      expect(JSON.stringify(body)).toContain('"errors":{"email":');
    });
  });

  describe('FormRequest error-bag routing and session flashing', () => {
    let app: Application;
    let router: Router;
    let kernel: Kernel;
    let manager: SessionManager;

    beforeEach(() => {
      ArraySessionStore.clear();
      app = new Application('/test');
      router = new Router(app);
      app.singleton('router', () => router);
      kernel = new Kernel(app);
      manager = new SessionManager({ driver: 'array' });
      app.instance('session', manager);
      kernel.use(makeStartSession(manager));
      setGlobalApp(app);

      router.post('/users', async (req: any) => {
        await new StoreUserRequest(req).validate();

        return 'created';
      });
      router.post('/register', async (req: any) => {
        await new RegisterRequest(req).validate();

        return 'registered';
      });
      router.get('/peek', async (req: any) => ({
        errors: req.session().get('errors') ?? null,
        oldInput: req.session().get('_old_input') ?? null,
        oldEmail: req.old('email', null),
        helperOld: old('email', null),
        helperFirst: errorsHelper().first('email'),
      }));
    });

    afterEach(() => {
      setGlobalApp(null as any);
    });

    const html = { accept: 'text/html' };

    function jsonBody(email: string, password = 'longenough'): string {
      return JSON.stringify({ email, password, username: '' });
    }

    async function failingPost(path = '/users'): Promise<string> {
      const res = await handle(kernel, 'POST', path, {
        headers: { ...html, 'content-type': 'application/json' },
        body: jsonBody('not-an-email'),
      });
      expect(res.status).toBe(422);

      const sid = cookieValue(res.cookies, 'orchestr_session');
      expect(sid).toBeTruthy();

      return sid!;
    }

    it('flashes the default bag and old input for the next request only', async () => {
      const sid = await failingPost('/users');
      const cookie = { ...html, cookie: `orchestr_session=${sid}` };

      const next = await handle(kernel, 'GET', '/peek', { headers: cookie });
      const peek = JSON.parse(next.body);

      expect(peek.errors).toEqual({
        default: { email: ['The email must be a valid email address.'] },
      });
      expect(peek.oldInput).toEqual({ email: 'not-an-email', username: '' });
      expect(peek.oldEmail).toBe('not-an-email');
      expect(peek.helperOld).toBe('not-an-email');
      expect(peek.helperFirst).toBe('The email must be a valid email address.');

      const later = await handle(kernel, 'GET', '/peek', { headers: cookie });
      const aged = JSON.parse(later.body);

      expect(aged.errors).toBeNull();
      expect(aged.oldInput).toBeNull();
      expect(aged.helperFirst).toBe('');
    });

    it('rejects an empty required email but flashes the concrete field', async () => {
      const res = await handle(kernel, 'POST', '/users', {
        headers: { ...html, 'content-type': 'application/json' },
        body: JSON.stringify({ email: '', password: 'longenough' }),
      });
      expect(res.status).toBe(422);

      const sid = cookieValue(res.cookies, 'orchestr_session')!;
      const peek = JSON.parse(
        (await handle(kernel, 'GET', '/peek', { headers: { ...html, cookie: `orchestr_session=${sid}` } })).body
      );

      expect(Object.keys(peek.errors.default)).toEqual(['email']);
      expect(peek.oldInput).toEqual({ email: '' });
    });

    it('routes a FormRequest failure into its named bag', async () => {
      const res = await handle(kernel, 'POST', '/register', {
        headers: { ...html, 'content-type': 'application/json' },
        body: JSON.stringify({ username: '' }),
      });
      expect(res.status).toBe(422);

      const sid = cookieValue(res.cookies, 'orchestr_session')!;
      const peek = JSON.parse(
        (await handle(kernel, 'GET', '/peek', { headers: { ...html, cookie: `orchestr_session=${sid}` } })).body
      );

      expect(peek.errors).toEqual({ register: { username: ['The username field is required.'] } });
      // The default bag stays empty, so the other form renders no errors
      expect(peek.helperFirst).toBe('');
      expect(errorsHelperFrom(peek).getBag('register').first('username')).toBe('The username field is required.');
    });

    it('does not flash password fields into old input', async () => {
      const sid = await failingPost('/users');

      const peek = JSON.parse(
        (await handle(kernel, 'GET', '/peek', { headers: { ...html, cookie: `orchestr_session=${sid}` } })).body
      );

      expect(peek.oldInput).not.toHaveProperty('password');
    });

    it('merges into an already-flashed error bag', async () => {
      const sid = await failingPost('/users');
      const cookie = { ...html, cookie: `orchestr_session=${sid}` };

      // Fail a second form on the flashed session before the first flash expires
      const res = await handle(kernel, 'POST', '/register', {
        headers: { ...cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ username: '' }),
      });
      expect(res.status).toBe(422);

      const peek = JSON.parse((await handle(kernel, 'GET', '/peek', { headers: cookie })).body);

      expect(Object.keys(peek.errors).sort()).toEqual(['default', 'register']);
    });

    it('skips flashing for JSON requests, which get the 422 body only', async () => {
      const res = await handle(kernel, 'POST', '/users', {
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: jsonBody('not-an-email'),
      });

      expect(res.status).toBe(422);
      expect(JSON.parse(res.body).errors.email).toBeDefined();

      const sid = cookieValue(res.cookies, 'orchestr_session');
      expect(sid).toBeTruthy();

      const peek = JSON.parse(
        (await handle(kernel, 'GET', '/peek', { headers: { ...html, cookie: `orchestr_session=${sid}` } })).body
      );
      expect(peek.errors).toBeNull();
      expect(peek.oldInput).toBeNull();
    });

    it('renders a 422 HTML page for web failures without a session', async () => {
      const bare = new Application('/test');
      const bareRouter = new Router(bare);
      bare.singleton('router', () => bareRouter);
      const bareKernel = new Kernel(bare);
      bareRouter.post('/users', async (req: any) => {
        await new StoreUserRequest(req).validate();

        return 'created';
      });

      const res = await handle(bareKernel, 'POST', '/users', {
        headers: { ...html, 'content-type': 'application/json' },
        body: jsonBody('not-an-email'),
      });

      expect(res.status).toBe(422);
      expect(res.body).toContain('The email must be a valid email address.');
    });
  });
});

/**
 * Rebuild a ViewErrorBag from a flashed wire payload for assertions
 */
function errorsHelperFrom(peek: { errors: Record<string, Record<string, string[]>> }): ViewErrorBag {
  return ViewErrorBag.from(peek.errors);
}
