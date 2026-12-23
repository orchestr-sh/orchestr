/**
 * ViewErrorBag tests - named MessageBag containers as Laravel's
 * Illuminate\Support\ViewErrorBag: default-bag delegation, empty bags for
 * unknown names, session-style hydration and serialization.
 */

import { describe, expect, it } from 'vitest';
import { MessageBag } from '@/Support/MessageBag';
import { ViewErrorBag } from '@/Support/ViewErrorBag';

describe('ViewErrorBag', () => {
  describe('named bags', () => {
    it('starts empty', () => {
      const bag = new ViewErrorBag();

      expect(bag.getBags()).toEqual({});
      expect(bag.hasBag()).toBe(false);
      expect(bag.count()).toBe(0);
      expect(bag.any()).toBe(false);
    });

    it('stores multiple named bags', () => {
      const bag = new ViewErrorBag();

      bag.put('default', new MessageBag({ email: ['default email error'] }));
      bag.put('register', new MessageBag({ username: ['taken'] }));

      expect(bag.hasBag()).toBe(true);
      expect(bag.hasBag('register')).toBe(true);
      expect(bag.hasBag('checkout')).toBe(false);
      expect(Object.keys(bag.getBags())).toEqual(['default', 'register']);
    });

    it('answers an empty bag for unknown names', () => {
      const bag = new ViewErrorBag();

      const missing = bag.getBag('register');

      expect(missing).toBeInstanceOf(MessageBag);
      expect(missing.isEmpty()).toBe(true);
      expect(missing.first('email')).toBe('');
    });

    it('coerces plain records put into it', () => {
      const bag = new ViewErrorBag();

      bag.put('default', { email: ['required'] });

      expect(bag.getBag('default')).toBeInstanceOf(MessageBag);
      expect(bag.first('email')).toBe('required');
    });

    it('replaces a bag under an existing name', () => {
      const bag = new ViewErrorBag();

      bag.put('default', new MessageBag({ email: ['old'] }));
      bag.put('default', new MessageBag({ name: ['new'] }));

      expect(bag.messages()).toEqual({ name: ['new'] });
    });
  });

  describe('default-bag delegation', () => {
    const build = () => {
      const bag = new ViewErrorBag();

      bag.put('default', new MessageBag({ email: ['bad email', 'also bad'] }));
      bag.put('register', new MessageBag({ username: ['taken'] }));

      return bag;
    };

    it('counts and answers messages from the default bag only', () => {
      const bag = build();

      expect(bag.count()).toBe(2);
      expect(bag.any()).toBe(true);
      expect(bag.first('email')).toBe('bad email');
      expect(bag.firstIf(true, 'email')).toBe('bad email');
      expect(bag.get('email')).toEqual(['bad email', 'also bad']);
      expect(bag.has('email')).toBe(true);
      expect(bag.has('username')).toBe(false);
      expect(bag.hasAny('username')).toBe(false);
      expect(bag.missing('username')).toBe(true);
      expect(bag.keys()).toEqual(['email']);
      expect(bag.all()).toEqual(['bad email', 'also bad']);
      expect(bag.unique()).toEqual(['bad email', 'also bad']);
      expect(bag.messages()).toEqual({ email: ['bad email', 'also bad'] });
      expect(bag.getMessageBag()).toBeInstanceOf(MessageBag);
      expect(bag.isEmpty()).toBe(false);
      expect(bag.isNotEmpty()).toBe(true);
      expect(bag.format('<b>:message</b>')).toEqual(['<b>bad email</b>', '<b>also bad</b>']);
    });

    it('writes through to the default bag', () => {
      const bag = new ViewErrorBag();

      bag.add('email', 'required');
      bag.merge({ name: ['required'] });
      bag.forget('email');

      expect(bag.messages()).toEqual({ name: ['required'] });
    });

    it('delegates wildcard reads', () => {
      const bag = new ViewErrorBag();

      bag.put('default', new MessageBag({ 'items.0.name': ['a'], 'items.1.name': ['b'] }));

      expect(bag.has('items.*.name')).toBe(true);
      expect(bag.get('items.*.name')).toEqual({ 'items.0.name': ['a'], 'items.1.name': ['b'] });
    });

    it('exposes named bags through getBag', () => {
      const bag = build();

      expect(bag.getBag('register').first('username')).toBe('taken');
    });
  });

  describe('serialization', () => {
    const bag = () => {
      const each = new ViewErrorBag();

      each.put('default', new MessageBag({ email: ['bad email'] }));
      each.put('register', new MessageBag({ username: ['taken', 'short'] }));

      return each;
    };

    it('toPlain/toJSON maps bag names to message records', () => {
      const expected = {
        default: { email: ['bad email'] },
        register: { username: ['taken', 'short'] },
      };

      expect(bag().toPlain()).toEqual(expected);
      expect(bag().toArray()).toEqual(expected);
      expect(JSON.stringify(bag())).toBe(
        '{"default":{"email":["bad email"]},"register":{"username":["taken","short"]}}'
      );
    });

    it('toJson answers the full map', () => {
      expect(bag().toJson()).toContain('"register"');
    });

    it('stringifies the default bag like Laravel __toString', () => {
      expect(String(bag())).toBe('{"email":["bad email"]}');
      expect(new ViewErrorBag().toString()).toBe('{}');
    });
  });

  describe('from()', () => {
    it('passes through a ViewErrorBag instance', () => {
      const bag = new ViewErrorBag();

      expect(ViewErrorBag.from(bag)).toBe(bag);
    });

    it('wraps a MessageBag into the default bag', () => {
      const hydrated = ViewErrorBag.from(new MessageBag({ email: ['bad'] }));

      expect(hydrated.hasBag()).toBe(true);
      expect(hydrated.first('email')).toBe('bad');
    });

    it('hydrates a plain field => messages record into the default bag', () => {
      const hydrated = ViewErrorBag.from({ email: ['bad'], name: ['required'] });

      expect(hydrated.first('email')).toBe('bad');
      expect(hydrated.firstIf(true, 'name')).toBe('required');
    });

    it('hydrates the serialized named-bag map', () => {
      const hydrated = ViewErrorBag.from({
        default: { email: ['bad'] },
        register: { username: ['taken'] },
      });

      expect(hydrated.hasBag('register')).toBe(true);
      expect(hydrated.first('email')).toBe('bad');
      expect(hydrated.getBag('register').first('username')).toBe('taken');
    });

    it('recovers a structured-cloned bag shape from the array store', () => {
      const hydrated = ViewErrorBag.from(structuredClone(new ViewErrorBag().put('default', { email: ['bad'] })));

      expect(hydrated.first('email')).toBe('bad');
    });

    it('answers an empty bag for missing or nonsensical values', () => {
      expect(ViewErrorBag.from(undefined).any()).toBe(false);
      expect(ViewErrorBag.from(null).count()).toBe(0);
      expect(ViewErrorBag.from('nope').isEmpty()).toBe(true);
      expect(ViewErrorBag.from({}).hasBag('default')).toBe(true);
    });

    it('round-trips through JSON.stringify', () => {
      const original = new ViewErrorBag().put('register', new MessageBag({ email: ['bad'] }));
      const wire = JSON.parse(JSON.stringify(original));

      expect(ViewErrorBag.from(wire).getBag('register').get('email')).toEqual(['bad']);
    });
  });
});
