/**
 * MessageBag tests - Laravel's Illuminate\Support\MessageBag semantics:
 * unique adds, dot/wildcard keys, stable ordering, formatting and the
 * JSON-serializable `field => [messages]` shape.
 */

import { describe, expect, it } from 'vitest';
import { MessageBag } from '@/Support/MessageBag';

describe('MessageBag', () => {
  describe('add and unique-key behavior', () => {
    it('stores messages under their key in insertion order', () => {
      const bag = new MessageBag();

      bag.add('email', 'The email is required.');
      bag.add('name', 'The name is required.');
      bag.add('email', 'The email must be valid.');

      expect(bag.keys()).toEqual(['email', 'name']);
      expect(bag.getMessages()).toEqual({
        email: ['The email is required.', 'The email must be valid.'],
        name: ['The name is required.'],
      });
    });

    it('keeps multiple different messages per key', () => {
      const bag = new MessageBag({ email: ['first', 'second'] });

      expect(bag.get('email')).toEqual(['first', 'second']);
      expect(bag.count()).toBe(2);
    });

    it('ignores the exact same message under the same key', () => {
      const bag = new MessageBag();

      bag.add('email', 'duplicate');
      bag.add('email', 'duplicate');

      expect(bag.get('email')).toEqual(['duplicate']);
      expect(bag.count()).toBe(1);
    });

    it('keeps the same message under different keys', () => {
      const bag = new MessageBag();

      bag.add('email', 'required');
      bag.add('name', 'required');

      expect(bag.get('email')).toEqual(['required']);
      expect(bag.get('name')).toEqual(['required']);
    });

    it('de-duplicates constructor input per key but not across keys', () => {
      const bag = new MessageBag({ email: ['same', 'same', 'other'], name: ['same'] });

      expect(bag.get('email')).toEqual(['same', 'other']);
      expect(bag.get('name')).toEqual(['same']);
    });

    it('wraps single string values into lists', () => {
      const bag = new MessageBag({ email: 'one' });

      expect(bag.get('email')).toEqual(['one']);
    });

    it('adds conditionally with addIf', () => {
      const bag = new MessageBag();

      bag.addIf(true, 'email', 'present');
      bag.addIf(false, 'name', 'absent');

      expect(bag.has('email')).toBe(true);
      expect(bag.has('name')).toBe(false);
    });

    it('treats keys as flat strings, including dots and the generic star', () => {
      const bag = new MessageBag();

      bag.add('users.0.email', 'nested');
      bag.add('first\\.name', 'escaped');
      bag.add('*', 'generic');

      expect(bag.keys()).toEqual(['users.0.email', 'first\\.name', '*']);
      expect(bag.get('users.0.email')).toEqual(['nested']);
      expect(bag.get('*')).toEqual(['generic']);
    });

    it('keeps __proto__ a plain key instead of touching the prototype', () => {
      const bag = new MessageBag(JSON.parse('{"__proto__":["polluted"]}'));

      expect(bag.get('__proto__')).toEqual(['polluted']);
      expect(Object.prototype.hasOwnProperty.call({} as any, 'polluted')).toBe(false);
      expect((bag as any).polluted).toBeUndefined();
    });
  });

  describe('has, hasAny and missing', () => {
    const bag = () => {
      const each = new MessageBag();
      each.add('email', 'bad email');
      each.add('items.0.name', 'bad name');
      each.add('items.1.name', 'bad name again');
      return each;
    };

    it('has() checks every given key', () => {
      expect(bag().has('email')).toBe(true);
      expect(bag().has(['email', 'items.0.name'])).toBe(true);
      expect(bag().has('email', 'items.0.name')).toBe(true);
      expect(bag().has(['email', 'name'])).toBe(false);
      expect(bag().has('name')).toBe(false);
    });

    it('has() with no key answers whether the bag holds anything', () => {
      expect(bag().has()).toBe(true);
      expect(new MessageBag().has()).toBe(false);
    });

    it('has() matches wildcard patterns', () => {
      expect(bag().has('items.*.name')).toBe(true);
      expect(bag().has('items.*.price')).toBe(false);
    });

    it('hasAny() needs only one of the keys', () => {
      expect(bag().hasAny(['name', 'email'])).toBe(true);
      expect(bag().hasAny('name', 'password')).toBe(false);
      expect(bag().hasAny()).toBe(false);
    });

    it('missing() is the negation of hasAny()', () => {
      expect(bag().missing('name')).toBe(true);
      expect(bag().missing(['name', 'password'])).toBe(true);
      expect(bag().missing(['name', 'email'])).toBe(false);
    });

    it('is empty-aware', () => {
      const empty = new MessageBag();

      expect(empty.has('email')).toBe(false);
      expect(empty.hasAny('email')).toBe(false);
      expect(empty.missing('email')).toBe(true);
    });
  });

  describe('get and wildcard keys', () => {
    const bag = new MessageBag({
      email: ['bad email'],
      'items.0.name': ['name 0 required'],
      'items.1.name': ['name 1 required'],
      'items.0.price': ['price 0 invalid'],
    });

    it('returns the message list for an exact key', () => {
      expect(bag.get('email')).toEqual(['bad email']);
    });

    it('returns an empty list for unknown keys', () => {
      expect(bag.get('name')).toEqual([]);
    });

    it('returns a keyed map of matches for wildcard patterns', () => {
      expect(bag.get('items.*.name')).toEqual({
        'items.0.name': ['name 0 required'],
        'items.1.name': ['name 1 required'],
      });

      expect(bag.get('items.0.*')).toEqual({
        'items.0.name': ['name 0 required'],
        'items.0.price': ['price 0 invalid'],
      });
    });

    it('returns an empty map when a wildcard matches nothing', () => {
      expect(bag.get('items.*.quantity')).toEqual({});
    });

    it('formats messages through get with a format string', () => {
      expect(bag.get('email', '<li>:message</li>')).toEqual(['<li>bad email</li>']);
      expect(bag.get('items.*.name', ':key: :message')).toEqual({
        'items.0.name': ['items.0.name: name 0 required'],
        'items.1.name': ['items.1.name: name 1 required'],
      });
    });
  });

  describe('first', () => {
    const bag = new MessageBag({
      email: ['first message', 'second message'],
      'items.0.name': ['item name required'],
    });

    it('answers the first message of a key', () => {
      expect(bag.first('email')).toBe('first message');
    });

    it('answers the empty string for unknown keys', () => {
      expect(bag.first('name')).toBe('');
      expect(new MessageBag().first('name')).toBe('');
    });

    it('answers the first message overall without a key', () => {
      expect(bag.first()).toBe('first message');
    });

    it('follows the wildcard match order for pattern keys', () => {
      expect(bag.first('items.*.name')).toBe('item name required');
    });

    it('applies a format', () => {
      expect(bag.first('email', '<p>:message</p>')).toBe('<p>first message</p>');
    });

    it('firstIf only answers when the condition holds', () => {
      expect(bag.firstIf(true, 'email')).toBe('first message');
      expect(bag.firstIf(false, 'email')).toBe('');
    });
  });

  describe('all, unique, keys and count', () => {
    const bag = new MessageBag({
      email: ['bad email', 'also bad'],
      name: ['bad email'],
    });

    it('flattens every message in key insertion order', () => {
      expect(bag.all()).toEqual(['bad email', 'also bad', 'bad email']);
    });

    it('formats every message', () => {
      expect(bag.all(':key => :message')).toEqual(['email => bad email', 'email => also bad', 'name => bad email']);
    });

    it('unique() de-duplicates the flattened list', () => {
      expect(bag.unique()).toEqual(['bad email', 'also bad']);
    });

    it('counts messages, not keys', () => {
      expect(bag.count()).toBe(3);
    });

    it('reports emptiness', () => {
      expect(bag.any()).toBe(true);
      expect(bag.isNotEmpty()).toBe(true);
      expect(bag.isEmpty()).toBe(false);
      expect(new MessageBag().any()).toBe(false);
      expect(new MessageBag().isEmpty()).toBe(true);
    });
  });

  describe('format', () => {
    const bag = new MessageBag({ email: ['bad email'] });

    it('formats every message when no key is given', () => {
      expect(bag.format('<em>:message</em>')).toEqual(['<em>bad email</em>']);
    });

    it("formats one key's messages", () => {
      expect(bag.format(':key: :message', 'email')).toEqual(['email: bad email']);
    });

    it('supports the bag-wide default format', () => {
      bag.setFormat('<li>:message</li>');

      expect(bag.getFormat()).toBe('<li>:message</li>');
      expect(bag.get('email')).toEqual(['<li>bad email</li>']);
      expect(bag.first('email')).toBe('<li>bad email</li>');

      bag.setFormat(':message');

      expect(bag.get('email')).toEqual(['bad email']);
    });
  });

  describe('merge', () => {
    it('appends lists under existing keys like array_merge_recursive', () => {
      const bag = new MessageBag({ email: ['original'] });

      bag.merge({ email: ['merged'], name: ['new key'] });

      expect(bag.getMessages()).toEqual({
        email: ['original', 'merged'],
        name: ['new key'],
      });
    });

    it('accepts another bag', () => {
      const left = new MessageBag({ email: ['left'] });
      const right = new MessageBag({ name: ['right'] });

      left.merge(right);

      expect(left.keys()).toEqual(['email', 'name']);
      expect(right.keys()).toEqual(['name']);
    });

    it('keeps the same message twice when merged in (merge is not add)', () => {
      const bag = new MessageBag({ email: ['same'] });

      bag.merge({ email: ['same'] });

      expect(bag.get('email')).toEqual(['same', 'same']);
    });

    it('returns itself for chaining', () => {
      const bag = new MessageBag();

      expect(bag.merge({ email: ['x'] })).toBe(bag);
      expect(bag.add('name', 'y')).toBe(bag);
    });
  });

  describe('forget', () => {
    it('removes every message under a key', () => {
      const bag = new MessageBag({ email: ['a', 'b'], name: ['c'] });

      bag.forget('email');

      expect(bag.keys()).toEqual(['name']);
      expect(bag.has('email')).toBe(false);
    });
  });

  describe('serialization', () => {
    const bag = new MessageBag({ email: ['bad email', 'also bad'], name: ['required'] });

    it('toArray/getMessages/messages all answer the key => lists shape', () => {
      const expected = {
        email: ['bad email', 'also bad'],
        name: ['required'],
      };

      expect(bag.toArray()).toEqual(expected);
      expect(bag.messages()).toEqual(expected);
      expect(bag.getMessageBag()).toBe(bag);
    });

    it('jsonSerialize feeds JSON.stringify', () => {
      expect(JSON.stringify(bag)).toBe('{"email":["bad email","also bad"],"name":["required"]}');
    });

    it('toJson and toString answer the JSON object', () => {
      expect(bag.toJson()).toBe('{"email":["bad email","also bad"],"name":["required"]}');
      expect(String(bag)).toBe(bag.toJson());
    });

    it('round-trips through a fresh bag', () => {
      const clone = new MessageBag(JSON.parse(bag.toJson()));

      expect(clone.getMessages()).toEqual(bag.getMessages());
    });
  });
});
