import { describe, it, expect, afterEach } from 'vitest';
import { Fluent, fluent } from '@/Support/Fluent';
import { data_get } from '@/Support/helpers';

describe('Fluent', () => {
  afterEach(() => {
    Fluent.flushMacros();
  });

  describe('attribute access', () => {
    it('reads attributes passed to the constructor', () => {
      const join = new Fluent({ type: 'left', table: 'users' });

      expect(join.get('type')).toBe('left');
      expect(join.type).toBe('left');
      expect(join['table']).toBe('users');
    });

    it('starts empty and can be filled later', () => {
      const attributes = new Fluent();

      expect(attributes.isEmpty()).toBe(true);
      expect(attributes.isNotEmpty()).toBe(false);

      attributes.fill({ a: 1 });
      attributes.fill({ b: 2 });

      expect(attributes.toArray()).toEqual({ a: 1, b: 2 });
    });

    it('creates instances through make()', () => {
      const made = Fluent.make({ key: 'value' });

      expect(made).toBeInstanceOf(Fluent);
      expect(made.key).toBe('value');
    });

    it('writes through property access, set() and array access', () => {
      const attributes = new Fluent();

      attributes.one = 1;
      attributes.set('two', 2);
      attributes.offsetSet('three', 3);
      attributes['four'] = 4;

      expect(attributes.toArray()).toEqual({ one: 1, two: 2, three: 3, four: 4 });
    });

    it('returns itself from set() so writes chain', () => {
      const attributes = new Fluent();

      expect(attributes.set('a', 1).set('b', 2)).toBe(attributes);
    });

    it('defaults get() to null and accepts a default value or closure', () => {
      const attributes = new Fluent({ present: 'yes' });

      expect(attributes.get('missing')).toBeNull();
      expect(attributes.get('missing', 'fallback')).toBe('fallback');
      expect(attributes.get('missing', () => 'computed')).toBe('computed');
      expect(attributes.get('present')).toBe('yes');
    });

    it('supports dotted reads through data_get()', () => {
      const attributes = new Fluent({ nested: { deep: 'value' } });

      expect(attributes.get('nested')).toEqual({ deep: 'value' });
      expect(data_get(attributes, 'nested.deep')).toBe('value');
    });
  });

  describe('presence', () => {
    it('reports stored keys', () => {
      const attributes = new Fluent({ a: 1 });

      expect(attributes.has('a')).toBe(true);
      expect(attributes.has('b')).toBe(false);
      expect(attributes.offsetExists('a')).toBe(true);
      expect('a' in attributes).toBe(true);
    });

    it('treats a null value as absent for isset-style checks, like PHP', () => {
      const attributes = new Fluent();

      attributes.set('cleared', null);

      expect(attributes.value('cleared')).toBeNull();
      expect(attributes.has('cleared')).toBe(false);
      expect(attributes.offsetExists('cleared')).toBe(false);
      expect('cleared' in attributes).toBe(false);
    });

    it('distinguishes a stored null from a missing key through value()', () => {
      const attributes = new Fluent({ nothing: null });

      expect(attributes.value('nothing')).toBeNull();
      expect(attributes.value('nothing', 'fallback')).toBeNull();
      expect(attributes.value('missing', 'fallback')).toBe('fallback');
      expect(attributes.value('missing', () => 'computed')).toBe('computed');
      expect(attributes.offsetGet('nothing')).toBeNull();
    });
  });

  describe('array access', () => {
    it('reads and writes entries through the offset helpers', () => {
      const attributes = new Fluent();

      attributes.offsetSet('key', 'value');

      expect(attributes.offsetGet('key')).toBe('value');
      expect(attributes.offsetExists('key')).toBe(true);

      attributes.offsetUnset('key');

      expect(attributes.offsetExists('key')).toBe(false);
      expect(attributes.toArray()).toEqual({});
    });

    it('deletes entries through the delete operator', () => {
      const attributes = new Fluent({ a: 1, b: 2 });

      delete attributes.a;

      expect(attributes.has('a')).toBe(false);
      expect(attributes.has('b')).toBe(true);
    });
  });

  describe('dynamic methods', () => {
    it('calls closures stored on the object', () => {
      const query = new Fluent({
        on: (column: string) => `${column} is not null`,
        named: function (this: Fluent) {
          return this.get('table');
        },
        table: 'users',
      });

      expect((query as any).on('email')).toBe('email is not null');
      expect((query as any).named()).toBe('users');
    });

    it('records attributes for unknown method calls through __call', () => {
      const join = new Fluent();

      expect(join.__call('type', 'left')).toBe(join);
      expect(join.__call('explicit')).toBe(join);
      expect(join.explicit).toBe(true);

      expect(join.toArray()).toEqual({ type: 'left', explicit: true });
    });

    it('prefers a stored closure over attribute recording', () => {
      const join = new Fluent({ where: () => 'called' });

      expect(join.__call('where', 'ignored')).toBe('called');
      expect(join.has('where')).toBe(true);
    });

    it('routes __call to a registered macro', () => {
      Fluent.macro('describe', function (this: Fluent) {
        return `${this.get('table')} on ${this.get('type')}`;
      });

      const join = new Fluent({ table: 'users', type: 'left' });

      expect(join.__call('describe')).toBe('users on left');
      expect((join as any).describe()).toBe('users on left');
    });

    it('keeps real methods ahead of stored attributes', () => {
      const attributes = new Fluent({ get: () => 'shadowed' });

      expect(attributes.get('get')).toBe(attributes.value('get'));
      expect(typeof attributes.toArray).toBe('function');
    });
  });

  describe('serialization', () => {
    it('converts to a plain object copy', () => {
      const attributes = new Fluent({ a: 1 });

      const copy = attributes.toArray();
      attributes.set('b', 2);

      expect(copy).toEqual({ a: 1 });
      expect(attributes.toArray()).toEqual({ a: 1, b: 2 });
      expect(attributes.getAttributes()).toEqual({ a: 1, b: 2 });
    });

    it('serializes to JSON without functions', () => {
      const attributes = new Fluent({ keep: 'value', drop: () => 'x', nothing: null });

      expect(attributes.jsonSerialize()).toEqual({ keep: 'value', drop: expect.any(Function), nothing: null });
      expect(attributes.toJson()).toBe('{"keep":"value","nothing":null}');
      expect(JSON.stringify(attributes)).toBe('{"keep":"value","nothing":null}');
    });

    it('pretty prints JSON', () => {
      const attributes = new Fluent({ a: 1 });

      expect(attributes.toPrettyJson(2)).toBe('{\n  "a": 1\n}');
    });

    it('nests through JSON.stringify when a fluent holds another fluent', () => {
      const outer = new Fluent({ inner: new Fluent({ a: 1 }), list: [new Fluent({ b: 2 })] });

      expect(JSON.stringify(outer)).toBe('{"inner":{"a":1},"list":[{"b":2}]}');
    });

    it('exposes the attribute keys to Object.keys and spreading', () => {
      const attributes = new Fluent({ a: 1, b: 2 });

      expect(Object.keys(attributes)).toEqual(['a', 'b']);
      expect({ ...attributes }).toEqual({ a: 1, b: 2 });
    });
  });

  describe('conditionable and macroable behaviour', () => {
    it('supports when/unless from the Conditionable trait', () => {
      const attributes = new Fluent({ table: 'users' });

      expect(attributes.when(true, (f: Fluent) => f.set('type', 'left'))).toBe(attributes);
      expect(attributes.when(false, (f: Fluent) => f.set('skipped', true))).toBe(attributes);
      expect(attributes.unless(true, (f: Fluent) => f.set('nope', true))).toBe(attributes);

      expect(attributes.toArray()).toEqual({ table: 'users', type: 'left' });
    });

    it('flushes macros', () => {
      Fluent.macro('temporary', () => 'value');

      expect(Fluent.hasMacro('temporary')).toBe(true);

      Fluent.flushMacros();

      expect(Fluent.hasMacro('temporary')).toBe(false);
      expect((new Fluent() as any).temporary).toBeNull();
    });
  });

  describe('fluent() helper', () => {
    it('wraps a plain object and passes a fluent through', () => {
      const attributes = fluent({ a: 1 });

      expect(attributes).toBeInstanceOf(Fluent);
      expect(attributes.a).toBe(1);
      expect(fluent(attributes)).toBe(attributes);
      expect(fluent().toArray()).toEqual({});
    });
  });
});
