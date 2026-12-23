/**
 * Error bags in views: ShareErrorsFromSession hydrates the flashed session
 * payload into a ViewErrorBag, `@error` reads MessageBag/ViewErrorBag
 * containers (including Laravel's second bag argument and wildcard keys),
 * and templates can call the bag API directly.
 */

import { createRawRequest } from '@tests/Session/support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Application } from '@/Foundation/Application';
import { Request } from '@/Routing/Request';
import { ArraySessionStore } from '@/Session/Stores/ArraySessionStore';
import { setGlobalApp } from '@/Support/helpers';
import { MessageBag } from '@/Support/MessageBag';
import { ViewErrorBag } from '@/Support/ViewErrorBag';
import { makeShareErrorsFromSession } from '@/View/Middleware/ShareErrorsFromSession';
import { createViewSetup, type ViewTestSetup } from './support';

describe('error bags in views', () => {
  let setup: ViewTestSetup;

  beforeEach(() => {
    setup = createViewSetup();
  });

  afterEach(() => {
    setup.cleanup();
  });

  describe('@error with bag containers', () => {
    const template = "@error('email')<p>{{ $message }}</p>@enderror ok";

    it('renders from a MessageBag', async () => {
      const errors = new MessageBag({ email: ['bad email'] });

      expect(await setup.engine.renderString(template, { errors })).toBe('<p>bad email</p> ok');
    });

    it('renders from a ViewErrorBag default bag', async () => {
      const errors = new ViewErrorBag().put('default', new MessageBag({ email: ['bad email'] }));

      expect(await setup.engine.renderString(template, { errors })).toBe('<p>bad email</p> ok');
    });

    it('falls through when the field has no errors', async () => {
      const errors = new MessageBag({ name: ['required'] });

      expect(await setup.engine.renderString(template, { errors })).toBe(' ok');
    });

    it('supports @else blocks', async () => {
      const template2 = "@error('email')bad@else fine@enderror";
      const empty = new MessageBag();

      expect(await setup.engine.renderString(template2, { errors: empty })).toBe(' fine');
    });

    it('resolves the second argument against named bags', async () => {
      const errors = new ViewErrorBag()
        .put('default', new MessageBag({ email: ['default error'] }))
        .put('register', new MessageBag({ username: ['taken'] }));

      const named = "@error('username', 'register'){{ $message }}@enderror";
      const missed = "@error('username'){{ $message }}@enderror";
      const unknownBag = "@error('username', 'checkout'){{ $message }}@enderror";

      expect(await setup.engine.renderString(named, { errors })).toBe('taken');
      expect(await setup.engine.renderString(missed, { errors })).toBe('');
      expect(await setup.engine.renderString(unknownBag, { errors })).toBe('');
    });

    it('matches wildcard field keys', async () => {
      const errors = new MessageBag({ 'items.0.name': ['first item bad'] });

      expect(await setup.engine.renderString("@error('items.*.name'){{ $message }}@enderror", { errors })).toBe(
        'first item bad'
      );
    });

    it('reads a serialized plain map too (session shape)', async () => {
      const plain = { default: { email: ['from session'] }, register: { username: ['taken'] } };

      expect(await setup.engine.renderString("@error('email'){{ $message }}@enderror", { errors: plain })).toBe(
        'from session'
      );
    });

    it('keeps working with the historical record shape', async () => {
      const legacy = { email: ['bad email'] };

      expect(await setup.engine.renderString("@error('email'){{ $message }}@enderror", { errors: legacy })).toBe(
        'bad email'
      );
    });

    it('lets templates call the bag API', async () => {
      const errors = new ViewErrorBag().put('default', new MessageBag({ email: ['bad email', 'also bad'] }));

      expect(await setup.engine.renderString('{{ errors.first("email") }}', { errors })).toBe('bad email');
      expect(await setup.engine.renderString('{{ errors.count() }}', { errors })).toBe('2');
      expect(await setup.engine.renderString('@if(errors.has("email"))x@endif', { errors })).toBe('x');
      expect(await setup.engine.renderString('{{ errors.any() ? "yes" : "no" }}', { errors })).toBe('yes');
    });
  });

  describe('ShareErrorsFromSession', () => {
    let app: Application;

    beforeEach(() => {
      app = new Application('/test');
      setGlobalApp(app);
    });

    afterEach(() => {
      setGlobalApp(null as any);
    });

    function requestWithSession(payload: Record<string, any>): Request {
      const req = new Request(createRawRequest('GET', '/'));
      const store = new ArraySessionStore({ driver: 'array' }, 'test-session');
      store.start();

      for (const [key, value] of Object.entries(payload)) {
        store.put(key, value);
      }

      req.setSession(store);

      return req;
    }

    async function shareErrors(payload: Record<string, any> | undefined): Promise<ViewErrorBag> {
      const middleware = makeShareErrorsFromSession(setup.factory);
      let nextRan = false;

      await middleware(requestWithSession(payload ?? {}), undefined as any, async () => {
        nextRan = true;
      });

      expect(nextRan).toBe(true);

      return setup.factory.getShared().errors as ViewErrorBag;
    }

    it('shares a hydrated ViewErrorBag built from the flashed plain map', async () => {
      const shared = await shareErrors({ errors: { register: { username: ['taken'] } } });

      expect(shared).toBeInstanceOf(ViewErrorBag);
      expect(shared.hasBag('register')).toBe(true);
      expect(shared.getBag('register').first('username')).toBe('taken');
    });

    it('wraps the legacy raw record into the default bag', async () => {
      const shared = await shareErrors({ errors: { email: ['bad'] } });

      expect(shared.first('email')).toBe('bad');
    });

    it('shares an empty bag when nothing was flashed', async () => {
      const shared = await shareErrors(undefined);

      expect(shared).toBeInstanceOf(ViewErrorBag);
      expect(shared.count()).toBe(0);
      expect(shared.hasBag()).toBe(false);
    });

    it('feeds a real rendered view', async () => {
      setup.put('form', "@error('email')<span>{{ $message }}</span>@enderror");

      const middleware = makeShareErrorsFromSession(setup.factory);
      await middleware(
        requestWithSession({ errors: { default: { email: ['bad email'] } } }),
        undefined as any,
        async () => undefined
      );

      expect(await setup.factory.make('form').render()).toBe('<span>bad email</span>');
    });
  });
});
