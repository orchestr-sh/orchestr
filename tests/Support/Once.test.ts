import { describe, it, expect, afterEach } from 'vitest';
import { once } from '@/Support/helpers';
import { Once } from '@/Support/Once';

describe('Once', () => {
  afterEach(() => {
    Once.flush();
  });

  describe('per instance memoisation', () => {
    it('runs the callback only once', () => {
      let runs = 0;
      const once_ = new Once<number>();

      const read = () => ++runs;

      expect(once_.value(read)).toBe(1);
      expect(once_.value(read)).toBe(1);
      expect(once_.value(read)).toBe(1);
      expect(runs).toBe(1);
    });

    it('keeps the first result even when the work would change', () => {
      let counter = 1;
      const memo = new Once<number>();

      const callback = () => counter++;

      expect(memo.value(callback)).toBe(1);

      counter = 100;

      expect(memo.value(callback)).toBe(1);
    });

    it('holds a single slot per instance, whoever the callback is', () => {
      const memo = new Once<string>();

      expect(memo.value(() => 'first')).toBe('first');
      expect(memo.value(() => 'second')).toBe('first');
    });

    it('caches a callback handed to the constructor until it is read', () => {
      let runs = 0;
      const lazy = new Once<string>(() => {
        runs++;

        return 'computed';
      });

      expect(runs).toBe(0);
      expect(lazy.value()).toBe('computed');
      expect(lazy.value()).toBe('computed');
      expect(runs).toBe(1);
    });

    it('throws when there is nothing to resolve', () => {
      expect(() => new Once().value()).toThrow('Once requires a callback to resolve its value.');
    });

    it('stores null and undefined results as resolved values', () => {
      let runs = 0;
      const memo = new Once<null | undefined>();

      const readNull = () => {
        runs++;

        return null;
      };

      expect(memo.value(readNull)).toBeNull();
      expect(memo.value(readNull)).toBeNull();
      expect(memo.has()).toBe(true);
      expect(runs).toBe(1);
    });

    it('addresses separate slots by key', () => {
      const memo = new Once<string>();

      expect(memo.value(() => 'a', 'first')).toBe('a');
      expect(memo.value(() => 'b', 'second')).toBe('b');
      expect(memo.value(() => 'ignored', 'first')).toBe('a');
      expect(memo.has('second')).toBe(true);
      expect(memo.has('third')).toBe(false);
    });

    it('keeps keyed slots apart from the unkeyed value', () => {
      const memo = new Once<string>();

      memo.value(() => 'keyed', 'key');

      expect(memo.value(() => 'single')).toBe('single');
      expect(memo.value(() => 'other', 'key')).toBe('keyed');
    });

    it('forgets the values it captured', () => {
      const memo = new Once<number>();

      memo.value(() => 1);
      memo.value(() => 2, 'key');
      memo.forget();

      expect(memo.has()).toBe(false);
      expect(memo.has('key')).toBe(false);
      expect(memo.value(() => 3)).toBe(3);
    });
  });

  describe('the global instance', () => {
    it('is shared and recreated by flush()', () => {
      const instance = Once.instance();

      expect(Once.instance()).toBe(instance);

      Once.flush();

      expect(Once.instance()).not.toBe(instance);
    });

    it('caches the once() helper by callback identity', () => {
      let runs = 0;
      const load = () => ++runs;

      expect(once(load)).toBe(1);
      expect(once(load)).toBe(1);
      expect(runs).toBe(1);
    });

    it('caches keyed helper calls independently of the closure identity', () => {
      let runs = 0;

      const read = () => {
        runs++;

        return `run-${runs}`;
      };

      expect(once(read, 'report')).toBe('run-1');
      expect(once(read, 'report')).toBe('run-1');
      expect(once(read, 'other')).toBe('run-2');
      expect(runs).toBe(2);
    });

    it('does not leak one call site into another', () => {
      expect(once(() => 'a', 'first')).toBe('a');
      expect(once(() => 'b', 'second')).toBe('b');
    });
  });

  describe('enable() / disable()', () => {
    it('runs every callback immediately while disabled', () => {
      let runs = 0;
      const memo = new Once<number>();

      Once.disable();

      expect(Once.isEnabled()).toBe(false);
      expect(memo.value(() => ++runs)).toBe(1);
      expect(memo.value(() => ++runs)).toBe(2);

      Once.enable();

      expect(memo.value(() => ++runs)).toBe(3);
      expect(memo.value(() => ++runs)).toBe(3);
    });

    it('re-enables memoisation when flushed', () => {
      Once.disable();
      Once.flush();

      expect(Once.isEnabled()).toBe(true);
    });
  });
});
