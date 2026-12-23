import { describe, it, expect } from 'vitest';
import { Collection } from '@/Support/Collection';
import { Conditionable, applyConditionable, unless, when } from '@/Support/Traits/Conditionable';

class Bucket extends Conditionable {
  items: string[] = [];

  add(item: string): this {
    this.items.push(item);

    return this;
  }
}

class Plain {
  label: string = 'plain';

  tag(value: string): string {
    return `${this.label}:${value}`;
  }
}

applyConditionable(Plain);

describe('Conditionable', () => {
  describe('when()', () => {
    it('applies the callback when the value is truthy', () => {
      const bucket = new Bucket();

      expect(bucket.when(true, (b) => b.add('a'))).toBe(bucket);
      expect(bucket.items).toEqual(['a']);
    });

    it('applies the default callback when the value is falsy', () => {
      const bucket = new Bucket();

      bucket.when(
        false,
        (b) => b.add('yes'),
        (b) => b.add('no')
      );

      expect(bucket.items).toEqual(['no']);
    });

    it('returns the target when the branch has no callback', () => {
      const bucket = new Bucket();

      expect(bucket.when(false)).not.toBe(bucket);
      expect(bucket.when(false, (b) => b.add('skipped'))).toBe(bucket);
      expect(bucket.items).toEqual([]);
    });

    it('hands the resolved value to the callback', () => {
      const bucket = new Bucket();

      bucket.when(5, (b, value) => {
        b.add(`seen-${value}`);
      });

      expect(bucket.items).toEqual(['seen-5']);
    });

    it('resolves a closure condition against the target', () => {
      const bucket = new Bucket();

      bucket.add('one');

      bucket.when(
        (b: Bucket) => b.items.length === 1,
        (b) => b.add('two')
      );
      bucket.when(
        (b: Bucket) => b.items.length === 99,
        (b) => b.add('never')
      );

      expect(bucket.items).toEqual(['one', 'two']);
    });

    it('keeps a callback result instead of the target', () => {
      const bucket = new Bucket();

      expect(bucket.when(true, () => 'result')).toBe('result');
    });

    it('treats PHP-falsy strings the way Laravel does', () => {
      const bucket = new Bucket();

      bucket.when('0', (b) => b.add('zero'));

      expect(bucket.items).toEqual([]);
    });

    it('passes through an undefined condition without a callback', () => {
      const bucket = new Bucket();

      expect(bucket.when(undefined, (b) => b.add('nope'))).toBe(bucket);
    });
  });

  describe('unless()', () => {
    it('applies the callback when the value is falsy', () => {
      const bucket = new Bucket();

      bucket.unless(false, (b) => b.add('fallback'));

      expect(bucket.items).toEqual(['fallback']);
    });

    it('applies the default callback when the value is truthy', () => {
      const bucket = new Bucket();

      bucket.unless(
        true,
        (b) => b.add('skipped'),
        (b) => b.add('applied')
      );

      expect(bucket.items).toEqual(['applied']);
    });

    it('mirrors when() for the target return', () => {
      const bucket = new Bucket();

      expect(bucket.unless(true, (b) => b.add('nope'))).toBe(bucket);
      expect(bucket.unless(true)).not.toBe(bucket);
    });
  });

  describe('higher order proxies', () => {
    it('forwards calls to the target while the condition holds', () => {
      const bucket = new Bucket();

      bucket.when(true).add('forwarded');

      expect(bucket.items).toEqual(['forwarded']);
    });

    it('short-circuits back to the target when the condition fails', () => {
      const bucket = new Bucket();

      const returned = bucket.when(false).add('skipped');

      expect(bucket.items).toEqual([]);
      expect(returned).toBe(bucket);
    });

    it('negates the condition for unless()', () => {
      const bucket = new Bucket();

      bucket.unless(true).add('skipped');
      bucket.unless(false).add('kept');

      expect(bucket.items).toEqual(['kept']);
    });

    it('captures the condition from a method call when none is given', () => {
      class Flip {
        flips: number = 0;
        log: string[] = [];

        active(): boolean {
          return ++this.flips === 1;
        }

        record(value: string): this {
          this.log.push(value);

          return this;
        }
      }

      const flip = new Flip();

      // `active()` resolves truthy, so it becomes the condition and the rest of
      // the chain still runs against the target.
      (when(flip) as any).active().record('first');

      expect(flip.log).toEqual(['first']);

      const second = new Flip();
      second.flips = 1;

      (when(second) as any).active().record('skipped');

      expect(second.log).toEqual([]);
    });

    it('captures the condition from a property read when none is given', () => {
      class Bag {
        enabled: boolean = false;
        items: string[] = [];

        add(item: string): this {
          this.items.push(item);

          return this;
        }
      }

      const on = new Bag();
      on.enabled = true;

      const reading: any = when(on);
      reading.enabled;
      reading.add('kept');

      expect(on.items).toEqual(['kept']);

      const off = new Bag();

      const muted: any = when(off);
      muted.enabled;
      muted.add('skipped');

      expect(off.items).toEqual([]);
    });

    it('lets a chain continue across conditionals', () => {
      const bucket = new Bucket();

      bucket.when(true).add('a');
      bucket.when(false).add('b');
      bucket.when(true, (b: Bucket) => b.add('c'));

      expect(bucket.items).toEqual(['a', 'c']);
    });

    it('exposes the condition control surface of the proxy', () => {
      const bucket = new Bucket();
      const proxy: any = bucket.when(true);

      expect(proxy.condition(false)).toBe(proxy);

      proxy.add('skipped');

      expect(bucket.items).toEqual([]);

      proxy.negateConditionOnCapture();

      expect(bucket.items).toEqual([]);
    });
  });

  describe('free functions for arbitrary objects', () => {
    it('works on objects that do not use the trait', () => {
      const record = { total: 0 };

      expect(
        when(record, true, (target) => {
          target.total += 1;
        })
      ).toBe(record);

      expect(
        unless(record, true, (target) => {
          target.total += 100;
        })
      ).toBe(record);

      expect(record.total).toBe(1);
    });

    it('resolves closures against the target', () => {
      const target = { enabled: true, hits: 0 };

      when(
        target,
        (t: typeof target) => t.enabled,
        (t) => {
          t.hits += 1;
        }
      );

      unless(
        target,
        (t: typeof target) => t.enabled,
        (t) => {
          t.hits += 10;
        }
      );

      expect(target.hits).toBe(1);
    });

    it('applies to framework objects such as collections', () => {
      const collection = new Collection<number>([1, 2, 3]);

      const doubled = when(collection, collection.isNotEmpty(), (items) => items.map((n) => n * 2));

      expect(doubled).toEqual([2, 4, 6]);
    });

    it('adds when/unless to an existing class through applyConditionable', () => {
      const plain = new Plain();

      expect((plain as any).when(true, (p: Plain) => p.tag('yes'))).toBe('plain:yes');
      expect((plain as any).unless(false, (p: Plain) => p.tag('no'))).toBe('plain:no');
    });
  });
});
