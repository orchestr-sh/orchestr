/**
 * LazyCollection tests
 *
 * The ticket's core promises: sources are pulled only as far as the consumer
 * needs (proven with pull counters and endless generators), one-shot generators
 * refuse to be traversed twice unless remembered, cleanup runs on completion,
 * early termination and errors, and every shared operator yields exactly what
 * the eager Collection yields for finite inputs.
 */

import { describe, it, expect } from 'vitest';
import type { CollectionKey } from '@/Support/Collection';
import { Collection, collect } from '@/Support/Collection';
import { LazyCollection, ItemNotFoundException, MultipleItemsFoundException } from '@/Support/LazyCollection';

interface UserRecord {
  id: number;
  name: string;
  age: number;
  role: string;
}

const USERS: UserRecord[] = [
  { id: 1, name: 'Anna', age: 30, role: 'admin' },
  { id: 2, name: 'Ben', age: 25, role: 'user' },
  { id: 3, name: 'Cala', age: 35, role: 'user' },
];

/**
 * Endless 1, 2, 3, ...; optionally reports every pull.
 */
function* endless(pulled?: { count: number }): Generator<number> {
  let next = 1;

  while (true) {
    if (pulled) {
      pulled.count++;
    }

    yield next++;
  }
}

/**
 * A plain one-shot generator over values.
 */
function* over(values: readonly number[]): Generator<number> {
  for (const value of values) {
    yield value;
  }
}

/**
 * Flatten a Collection / LazyCollection / value into a comparable snapshot.
 */
function snapshot(value: any): any {
  if (value instanceof LazyCollection) {
    return snapshot(value.collect());
  }

  if (value instanceof Collection) {
    return { keys: value.keys().all(), values: value.all().map(snapshot) };
  }

  if (Array.isArray(value)) {
    return value.map(snapshot);
  }

  return value;
}

describe('LazyCollection', () => {
  // -------------------------------------------------------------------------
  // Factories
  // -------------------------------------------------------------------------

  describe('factories', () => {
    it('make() wraps arrays, iterables and generator functions', () => {
      expect(LazyCollection.make([1, 2, 3]).all()).toEqual([1, 2, 3]);
      expect(LazyCollection.make(new Set([1, 2])).all()).toEqual([1, 2]);
      expect(LazyCollection.make(() => over([4, 5])).all()).toEqual([4, 5]);
      expect(LazyCollection.make().all()).toEqual([]);
    });

    it('from() wraps arrays, records, collections and iterables', () => {
      expect(LazyCollection.from([1, 2]).all()).toEqual([1, 2]);
      expect(LazyCollection.from<number>({ a: 1, b: 2 }).collect().keys().all()).toEqual(['a', 'b']);

      const eager = collect(USERS);
      expect(LazyCollection.from(eager).all()).toEqual(eager.all());
      expect(LazyCollection.from(eager).collect().all()).toEqual(eager.all());

      const lazy = LazyCollection.from([7]);
      expect(LazyCollection.from(lazy)).toBe(lazy);
    });

    it('from() keeps the string keys of keyed collections', () => {
      const keyed = collect<number>({ a: 1, b: 2 });
      const lazy = LazyCollection.from(keyed);

      expect(lazy.collect().keys().all()).toEqual(['a', 'b']);
      expect(lazy.collect().all()).toEqual([1, 2]);
    });

    it('times() counts up and maps, and stays lazy', () => {
      expect(LazyCollection.times(3).all()).toEqual([1, 2, 3]);
      expect(LazyCollection.times(3, (index) => index * 2).all()).toEqual([2, 4, 6]);
      expect(LazyCollection.times(0).all()).toEqual([]);
      expect(LazyCollection.times(-4).all()).toEqual([]);

      let called = 0;
      expect(
        LazyCollection.times(1_000_000, (index) => (called++, index))
          .take(2)
          .all()
      ).toEqual([1, 2]);
      expect(called).toBe(2);
    });

    it('range() walks up and down like Collection.range', () => {
      expect(LazyCollection.range(1, 5).all()).toEqual(Collection.range(1, 5).all());
      expect(LazyCollection.range(5, 1).all()).toEqual(Collection.range(5, 1).all());
      expect(LazyCollection.range(0, 10, 3).all()).toEqual(Collection.range(0, 10, 3).all());
      expect(LazyCollection.range(10, 0, 4).all()).toEqual(Collection.range(10, 0, 4).all());

      // A range to the ends of the number line is still instant when taken from.
      expect(LazyCollection.range(1, Number.MAX_SAFE_INTEGER).take(3).all()).toEqual([1, 2, 3]);
    });

    it('empty() has nothing and never hangs', () => {
      const lazy = LazyCollection.empty();

      expect(lazy.all()).toEqual([]);
      expect(lazy.isEmpty()).toBe(true);
      expect(lazy.count()).toBe(0);
    });

    it('fromEntries() carries explicit keys through the chain', () => {
      const lazy = LazyCollection.fromEntries<number>([
        ['a', 1],
        ['b', 2],
      ]);

      expect(
        lazy
          .map((value) => value * 10)
          .collect()
          .keys()
          .all()
      ).toEqual(['a', 'b']);
      expect(lazy.collect().all()).toEqual([1, 2]);
    });

    it('an endless generator can be taken from and collected without hanging', () => {
      const lazy = LazyCollection.make(() => endless());

      expect(lazy.take(5).all()).toEqual([1, 2, 3, 4, 5]);
      expect(
        lazy
          .map((n) => n * 2)
          .take(3)
          .all()
      ).toEqual([2, 4, 6]);
      expect(
        lazy
          .filter((n) => n % 3 === 0)
          .take(3)
          .all()
      ).toEqual([3, 6, 9]);
    });
  });

  // -------------------------------------------------------------------------
  // Laziness
  // -------------------------------------------------------------------------

  describe('laziness', () => {
    it('chained operations pull only the values they need', () => {
      const pulled = { count: 0 };
      let mapped = 0;
      let filtered = 0;

      const result = LazyCollection.make(() => endless(pulled))
        .map((value) => (mapped++, value * 2))
        .filter((value) => (filtered++, value > 4))
        .take(3)
        .all();

      expect(result).toEqual([6, 8, 10]);
      expect(pulled.count).toBe(5);
      expect(mapped).toBe(5);
      expect(filtered).toBe(5);
    });

    it('first() pulls only up to the match', () => {
      const pulled = { count: 0 };

      expect(LazyCollection.make(() => endless(pulled)).first((value) => value === 4)).toBe(4);
      expect(pulled.count).toBe(4);
    });

    it('isEmpty() pulls exactly one value', () => {
      const pulled = { count: 0 };

      expect(LazyCollection.make(() => endless(pulled)).isEmpty()).toBe(false);
      expect(pulled.count).toBe(1);
    });

    it('skip() consumes without buffering and only pulls what remains', () => {
      const pulled = { count: 0 };

      expect(
        LazyCollection.make(() => endless(pulled))
          .skip(5)
          .take(2)
          .all()
      ).toEqual([6, 7]);
      expect(pulled.count).toBe(7);
    });

    it('chunk() buffers one chunk at a time', () => {
      const pulled = { count: 0 };
      const chunks = LazyCollection.make(() => endless(pulled)).chunk(3);

      const iterator = chunks[Symbol.iterator]();
      expect(iterator.next().value?.all()).toEqual([1, 2, 3]);
      expect(pulled.count).toBe(3);
      expect(iterator.next().value?.all()).toEqual([4, 5, 6]);
      expect(pulled.count).toBe(6);
      iterator.return?.();
    });

    it('takeWhile() and skipUntil() stop pulling at the condition', () => {
      const whilePulled = { count: 0 };
      expect(
        LazyCollection.make(() => endless(whilePulled))
          .takeWhile((n) => n < 4)
          .all()
      ).toEqual([1, 2, 3]);
      expect(whilePulled.count).toBe(4);

      const untilPulled = { count: 0 };
      expect(
        LazyCollection.make(() => endless(untilPulled))
          .skipUntil((n) => n >= 4)
          .take(2)
          .all()
      ).toEqual([4, 5]);
      expect(untilPulled.count).toBe(5);
    });

    it('tapEach() only sees the values that are pulled', () => {
      const seen: number[] = [];
      const pulled = { count: 0 };

      expect(
        LazyCollection.make(() => endless(pulled))
          .tapEach((value) => seen.push(value))
          .take(2)
          .all()
      ).toEqual([1, 2]);
      expect(seen).toEqual([1, 2]);
    });

    it('zip() with an endless source stops at the finite input', () => {
      const pulled = { count: 0 };

      expect(
        LazyCollection.make(() => endless(pulled))
          .zip([10, 20, 30])
          .all()
      ).toEqual([
        [1, 10],
        [2, 20],
        [3, 30],
      ]);
      expect(pulled.count).toBe(3);
    });

    it('sole() stops at the second match', () => {
      const pulled = { count: 0 };

      // The first match is value 2, the second even value is 4, so the stream
      // stops right there: four pulls, never five.
      expect(() => LazyCollection.make(() => endless(pulled)).sole((n) => n % 2 === 0)).toThrow(
        MultipleItemsFoundException
      );
      expect(pulled.count).toBe(4);
    });
  });

  // -------------------------------------------------------------------------
  // Re-iteration and remember()
  // -------------------------------------------------------------------------

  describe('re-iteration and remember', () => {
    it('array-backed and factory-backed streams are rewindable', () => {
      const fromArray = LazyCollection.from([1, 2, 3]);
      expect(fromArray.all()).toEqual([1, 2, 3]);
      expect(fromArray.all()).toEqual([1, 2, 3]);

      let calls = 0;
      const fromFactory = LazyCollection.make(function* () {
        calls++;
        yield 1;
        yield 2;
      });

      expect(fromFactory.all()).toEqual([1, 2]);
      expect(fromFactory.all()).toEqual([1, 2]);
      expect(calls).toBe(2);
    });

    it('a one-shot generator fails with a clear error on rewind', () => {
      const lazy = LazyCollection.make(over([1, 2]));

      expect(lazy.all()).toEqual([1, 2]);
      expect(() => lazy.all()).toThrow(/already closed generator/);
      expect(() => lazy.all()).toThrow(/remember\(\)/);
    });

    it('one-shot failure surfaces through derived chains too', () => {
      const lazy = LazyCollection.make(over([1, 2, 3])).map((value) => value * 2);

      expect(lazy.all()).toEqual([2, 4, 6]);
      expect(() => lazy.all()).toThrow(/already closed generator/);
    });

    it('remember() replays cached values without re-pulling the source', () => {
      const pulled = { count: 0 };
      const remembered = LazyCollection.make(() => {
        const stream = endless(pulled);

        return stream;
      })
        .take(3)
        .remember();

      expect(remembered.all()).toEqual([1, 2, 3]);
      expect(remembered.all()).toEqual([1, 2, 3]);
      expect(pulled.count).toBe(3);
    });

    it('remember() on a one-shot generator makes it safely re-iterable', () => {
      const lazy = LazyCollection.make(over([1, 2, 3]));
      const remembered = lazy.remember();

      expect(remembered.all()).toEqual([1, 2, 3]);
      expect(remembered.all()).toEqual([1, 2, 3]);
      expect(remembered.collect().keys().all()).toEqual([0, 1, 2]);
    });

    it('remember() continues pulling after a partial pass', () => {
      const pulled = { count: 0 };
      const remembered = LazyCollection.make(() => endless(pulled)).remember();

      expect(remembered.take(2).all()).toEqual([1, 2]);
      expect(pulled.count).toBe(2);
      expect(remembered.take(4).all()).toEqual([1, 2, 3, 4]);
      expect(pulled.count).toBe(4);
    });

    it('a drained collection still exposes its keys via collect()', () => {
      const lazy = LazyCollection.from([10, 20]);

      expect(lazy.collect().all()).toEqual([10, 20]);
      expect(lazy.collect().keys().all()).toEqual([0, 1]);
    });
  });

  // -------------------------------------------------------------------------
  // Cleanup and error handling
  // -------------------------------------------------------------------------

  describe('cleanup and errors', () => {
    it('cleanup runs when the stream completes', () => {
      const closed: string[] = [];
      const lazy = LazyCollection.make(
        () => over([1, 2]),
        () => closed.push('closed')
      );

      expect(lazy.all()).toEqual([1, 2]);
      expect(closed).toEqual(['closed']);
    });

    it('cleanup runs on early termination, including break and take', () => {
      const closed: string[] = [];
      const lazy = LazyCollection.make(
        () => endless(),
        () => closed.push('closed')
      );

      for (const value of lazy) {
        if (value === 2) {
          break;
        }
      }

      expect(closed).toEqual(['closed']);

      const closedAgain: string[] = [];
      const lazyAgain = LazyCollection.make(
        () => endless(),
        () => closedAgain.push('closed')
      );
      expect(lazyAgain.take(1).all()).toEqual([1]);
      expect(closedAgain).toEqual(['closed']);
    });

    it('cleanup runs when the consumer throws mid-stream', () => {
      const closed: string[] = [];
      const lazy = LazyCollection.make(
        () => endless(),
        () => closed.push('closed')
      );

      expect(() => {
        for (const value of lazy) {
          if (value === 3) {
            throw new Error('boom');
          }
        }
      }).toThrow('boom');

      expect(closed).toEqual(['closed']);
    });

    it('cleanup runs when a callback throws inside an operator', () => {
      const closed: string[] = [];
      const lazy = LazyCollection.make(
        () => over([1, 2, 3]),
        () => closed.push('closed')
      );

      expect(() =>
        lazy
          .map((value) => {
            if (value === 2) {
              throw new Error('map exploded');
            }

            return value;
          })
          .all()
      ).toThrow('map exploded');

      expect(closed).toEqual(['closed']);
    });

    it('errors thrown by the source generator propagate', () => {
      const exploded = () => {
        const stream = (function* () {
          yield 1;
          throw new Error('source exploded');
        })();

        return stream;
      };

      const closed: string[] = [];
      const lazy = LazyCollection.make(exploded, () => closed.push('closed'));

      expect(() => lazy.all()).toThrow('source exploded');
      expect(closed).toEqual(['closed']);
    });

    it('the generator own finally block runs on early termination', () => {
      const events: string[] = [];

      const source = function* (): Generator<number> {
        try {
          let next = 1;
          while (true) {
            yield next++;
          }
        } finally {
          events.push('generator closed');
        }
      };

      const lazy = LazyCollection.make(() => source());
      expect(lazy.take(2).all()).toEqual([1, 2]);
      expect(events).toEqual(['generator closed']);
    });

    it('remembered streams clean up when the cached source finishes', () => {
      const closed: string[] = [];
      const remembered = LazyCollection.make(
        () => over([1, 2]),
        () => closed.push('closed')
      ).remember();

      expect(remembered.all()).toEqual([1, 2]);
      expect(remembered.all()).toEqual([1, 2]);
      expect(closed).toEqual(['closed']);
    });
  });

  // -------------------------------------------------------------------------
  // Operators
  // -------------------------------------------------------------------------

  describe('operators', () => {
    it('map, mapInto, mapSpread and mapWithKeys', () => {
      expect(
        LazyCollection.from([1, 2, 3])
          .map((value, key) => `${key}:${value}`)
          .all()
      ).toEqual(['0:1', '1:2', '2:3']);

      class Box {
        constructor(
          public value: number,
          public key: CollectionKey
        ) {}
      }

      const boxes = LazyCollection.from([10, 20]).mapInto(Box);
      expect(boxes.all().map((box) => [box.value, box.key])).toEqual([
        [10, 0],
        [20, 1],
      ]);

      expect(
        LazyCollection.from<number[]>([
          [1, 2],
          [3, 4],
        ])
          .mapSpread((a: number, b: number) => a + b)
          .all()
      ).toEqual([3, 7]);

      const renamed = LazyCollection.from([
        { id: 1, name: 'Anna' },
        { id: 2, name: 'Ben' },
      ]).mapWithKeys((user) => [user.id, user.name]);
      expect(renamed.collect().keys().all()).toEqual([1, 2]);
      expect(renamed.collect().all()).toEqual(['Anna', 'Ben']);

      const manyPairs = LazyCollection.from(['ab', 'cd']).mapWithKeys((value) => [
        [value[0], value[0].toUpperCase()],
        [value[1], value[1].toUpperCase()],
      ]);
      expect(manyPairs.collect().keys().all()).toEqual(['a', 'b', 'c', 'd']);
    });

    it('filter, reject, where, whereIn, whereNotIn and firstWhere', () => {
      expect(LazyCollection.from([0, 1, '', 'x', null, 2]).filter().all()).toEqual([1, 'x', 2]);
      expect(
        LazyCollection.from([1, 2, 3, 4])
          .filter((value) => value % 2 === 0)
          .all()
      ).toEqual([2, 4]);
      expect(
        LazyCollection.from([1, 2, 3, 4])
          .reject((value) => value % 2 === 0)
          .all()
      ).toEqual([1, 3]);

      const users = LazyCollection.from<UserRecord>(USERS);
      expect(users.where('role', 'user').all()).toEqual([USERS[1], USERS[2]]);
      expect(users.where('age', '>=', 30).all()).toEqual([USERS[0], USERS[2]]);
      expect(users.where((user) => user.name === 'Ben').all()).toEqual([USERS[1]]);
      expect(users.whereIn('name', ['Anna', 'Ben']).all()).toEqual([USERS[0], USERS[1]]);
      expect(users.whereNotIn('name', ['Anna', 'Ben']).all()).toEqual([USERS[2]]);
      expect(users.whereIn('age', ['30'], true).all()).toEqual([]);
      expect(users.whereIn('age', ['30']).all()).toEqual([USERS[0]]);
      expect(users.firstWhere('role', 'user')?.name).toBe('Ben');
    });

    it('each and eachSpread', () => {
      const seen: Array<[number, CollectionKey]> = [];
      const lazy = LazyCollection.from([1, 2, 3]);

      expect(lazy.each((value, key) => seen.push([value, key]))).toBe(lazy);
      expect(seen).toEqual([
        [1, 0],
        [2, 1],
        [3, 2],
      ]);

      const stopped: number[] = [];
      expect(
        LazyCollection.from([1, 2, 3]).each((value) => {
          stopped.push(value);

          return value === 2 ? false : undefined;
        })
      ).toBeInstanceOf(LazyCollection);
      expect(stopped).toEqual([1, 2]);

      const spread: string[] = [];
      LazyCollection.from<[string, number]>([
        ['a', 1],
        ['b', 2],
      ]).eachSpread((letter: string, number: number) => spread.push(`${letter}${number}`));
      expect(spread).toEqual(['a1', 'b2']);
    });

    it('flatMap and collapse', () => {
      expect(
        LazyCollection.from([1, 2, 3])
          .flatMap((value) => [value, value * 10])
          .all()
      ).toEqual([1, 10, 2, 20, 3, 30]);

      expect(
        LazyCollection.from([[1, 2], collect([3]), 4, [5]])
          .collapse()
          .all()
      ).toEqual([1, 2, 3, 4, 5]);

      expect(
        LazyCollection.from([1, 2])
          .flatMap((value) => collect([value, value]))
          .all()
      ).toEqual([1, 1, 2, 2]);
    });

    it('flatten walks to the requested depth', () => {
      const nested = LazyCollection.from([[1, [2, [3]]], 4]);

      expect(nested.flatten().all()).toEqual([1, 2, 3, 4]);
      expect(nested.flatten(1).all()).toEqual([1, [2, [3]], 4]);
      expect(nested.flatten(2).all()).toEqual([1, 2, [3], 4]);
    });

    it('take, limit, skip, takeUntil, takeWhile, skipUntil, skipWhile', () => {
      const lazy = LazyCollection.from([1, 2, 3, 4, 5]);

      expect(lazy.take(2).all()).toEqual([1, 2]);
      expect(lazy.limit(3).all()).toEqual([1, 2, 3]);
      expect(lazy.take(0).all()).toEqual([]);
      expect(lazy.take(-2).all()).toEqual([4, 5]);
      expect(lazy.skip(2).all()).toEqual([3, 4, 5]);
      expect(lazy.skip(0).all()).toEqual([1, 2, 3, 4, 5]);
      expect(lazy.takeUntil(4).all()).toEqual([1, 2, 3]);
      expect(lazy.takeUntil((value) => value > 3).all()).toEqual([1, 2, 3]);
      expect(lazy.takeWhile((value) => value < 4).all()).toEqual([1, 2, 3]);
      expect(lazy.skipUntil(4).all()).toEqual([4, 5]);
      expect(lazy.skipWhile((value) => value < 4).all()).toEqual([4, 5]);
    });

    it('chunk, sliding and chunkWhile', () => {
      const lazy = LazyCollection.from([1, 2, 3, 4, 5]);

      expect(
        lazy
          .chunk(2)
          .all()
          .map((chunk) => chunk.all())
      ).toEqual([[1, 2], [3, 4], [5]]);
      expect(lazy.chunk(2).all()[0]).toBeInstanceOf(Collection);
      expect(LazyCollection.from<number>({ a: 1, b: 2, c: 3 }).chunk(2, true).all()[0]!.keys().all()).toEqual([
        'a',
        'b',
      ]);
      expect(() => LazyCollection.from([1]).chunk(0)).toThrow('Size must be at least 1.');
      expect(() => LazyCollection.from([1]).sliding(0)).toThrow('Size must be at least 1.');
      expect(() => LazyCollection.from([1]).sliding(2, 0)).toThrow('Step must be at least 1.');

      expect(
        lazy
          .sliding(3)
          .all()
          .map((window) => window.all())
      ).toEqual([
        [1, 2, 3],
        [2, 3, 4],
        [3, 4, 5],
      ]);
      expect(
        lazy
          .sliding(2, 2)
          .all()
          .map((window) => window.all())
      ).toEqual([
        [1, 2],
        [3, 4],
      ]);

      const grouped = LazyCollection.from(['a', 'a', 'b', 'a', 'b']).chunkWhile((value, _key, chunk) => {
        const last = chunk.last();

        return last === undefined || value === last;
      });
      expect(grouped.all().map((chunk) => chunk.all())).toEqual([['a', 'a'], ['b'], ['a'], ['b']]);
    });

    it('unique, duplicates, countBy, groupBy, keyBy and pluck', () => {
      expect(LazyCollection.from([1, '1', 2, 2, 2]).unique().all()).toEqual([1, 2]);
      expect(LazyCollection.from([1, '1', 2]).unique(undefined, true).all()).toEqual([1, '1', 2]);
      expect(LazyCollection.from(USERS).unique('role').all()).toEqual([USERS[0], USERS[1]]);
      expect(LazyCollection.from([1, 2, 2, 3, 2]).duplicates().all()).toEqual([2, 2]);
      expect(LazyCollection.from(USERS).duplicates('role').all()).toEqual([USERS[2]]);
      expect(LazyCollection.from(['a', 'b', 'a', 'a', 'b']).countBy().all()).toEqual([3, 2]);
      expect(LazyCollection.from(USERS).countBy('role').all()).toEqual([1, 2]);
      expect(
        LazyCollection.from([1, 2, 3, 4])
          .countBy((value) => (value % 2 === 0 ? 'even' : 'odd'))
          .all()
      ).toEqual([2, 2]);

      const byRole = LazyCollection.from(USERS).groupBy('role');
      expect(byRole.collect().keys().all()).toEqual(['admin', 'user']);
      expect(byRole.all().map((group) => group.count())).toEqual([1, 2]);

      const keyed = LazyCollection.from(USERS).keyBy('name');
      expect(keyed.collect().keys().all()).toEqual(['Anna', 'Ben', 'Cala']);

      expect(LazyCollection.from(USERS).pluck('name').all()).toEqual(['Anna', 'Ben', 'Cala']);
      expect(LazyCollection.from(USERS).pluck('name', 'id').collect().keys().all()).toEqual([1, 2, 3]);
      expect(
        LazyCollection.from(USERS)
          .pluck((user) => user.age)
          .all()
      ).toEqual([30, 25, 35]);
    });

    it('sort, sortBy and sortByDesc materialize without changing results', () => {
      expect(LazyCollection.from([3, 1, 2]).sort().all()).toEqual([1, 2, 3]);
      expect(
        LazyCollection.from([3, 1, 2])
          .sort((a, b) => b - a)
          .all()
      ).toEqual([3, 2, 1]);
      expect(
        LazyCollection.from(USERS)
          .sortBy('age')
          .all()
          .map((user) => user.name)
      ).toEqual(['Ben', 'Anna', 'Cala']);
      expect(
        LazyCollection.from(USERS)
          .sortByDesc('name')
          .all()
          .map((user) => user.name)
      ).toEqual(['Cala', 'Ben', 'Anna']);
    });

    it('first, last, sole, firstOrFail', () => {
      const lazy = LazyCollection.from([1, 2, 3]);

      expect(lazy.first()).toBe(1);
      expect(lazy.first((value) => value > 1)).toBe(2);
      expect(lazy.first(undefined, 3)).toBe(1);
      expect(LazyCollection.empty<number>().first(undefined, 9)).toBe(9);
      expect(lazy.last()).toBe(3);
      expect(lazy.last((value) => value < 3)).toBe(2);
      expect(LazyCollection.empty<number>().last(undefined, 9)).toBe(9);

      expect(LazyCollection.from([USERS[1]]).sole()).toBe(USERS[1]);
      expect(LazyCollection.from(USERS).sole('name', 'Ben')).toBe(USERS[1]);
      expect(() => LazyCollection.empty().sole()).toThrow(ItemNotFoundException);
      expect(() => LazyCollection.from(USERS).sole()).toThrow(MultipleItemsFoundException);
      expect(() => LazyCollection.from(USERS).sole('name', 'Zoe')).toThrow(ItemNotFoundException);

      expect(lazy.firstOrFail((value) => value === 2)).toBe(2);
      expect(() => LazyCollection.empty().firstOrFail()).toThrow(ItemNotFoundException);
      expect(LazyCollection.from(USERS).firstOrFail('role', 'admin')).toBe(USERS[0]);
    });

    it('concat, merge and zip', () => {
      const lazy = LazyCollection.from([1, 2]);

      expect(lazy.concat([3], collect([4]), 5).all()).toEqual([1, 2, 3, 4, 5]);
      expect(lazy.concat(LazyCollection.from([3])).all()).toEqual([1, 2, 3]);
      expect(lazy.merge([3, 4]).all()).toEqual([1, 2, 3, 4]);
      expect(LazyCollection.from<number>({ a: 1 }).merge({ a: 2, b: 3 }).collect().all()).toEqual([2, 3]);
      expect(
        LazyCollection.from([1, 2])
          .merge(LazyCollection.from([3]))
          .all()
      ).toEqual([1, 2, 3]);

      expect(
        LazyCollection.from(['a', 'b'])
          .zip([1, 2], collect(['x', 'y']))
          .all()
      ).toEqual([
        ['a', 1, 'x'],
        ['b', 2, 'y'],
      ]);
      expect(LazyCollection.from([1, 2, 3]).zip([1, 2]).all()).toEqual([
        [1, 1],
        [2, 2],
      ]);
    });

    it('tap, when and unless follow the Collection chaining conventions', () => {
      const lazy = LazyCollection.from([1, 2]);
      let tapped = 0;

      expect(lazy.tap((collection) => (tapped += collection.count()))).toBe(lazy);
      expect(tapped).toBe(2);

      expect(lazy.when(true, (collection) => collection.all())).toEqual([1, 2]);
      expect(lazy.when(false, (collection) => collection.all())).toBe(lazy);
      expect(
        lazy.when(
          false,
          () => 'nope',
          () => 'default'
        )
      ).toBe('default');
      expect(
        lazy.when(
          (collection) => collection.count() === 2,
          (collection) => collection.first()
        )
      ).toBe(1);
      expect(lazy.unless(true, () => 'skipped')).toBe(lazy);
      expect(lazy.unless(false, () => 'ran')).toBe('ran');
    });

    it('throttle releases values at most once per interval', () => {
      const started = Date.now();
      const values = LazyCollection.from([1, 2, 3]).throttle(0.01).all();
      const elapsed = Date.now() - started;

      expect(values).toEqual([1, 2, 3]);
      expect(elapsed).toBeGreaterThanOrEqual(20);
    });

    it('takeUntilTimeout stops at the deadline and reports it', () => {
      const lazy = LazyCollection.from([1, 2, 3]);

      expect(lazy.takeUntilTimeout(new Date(Date.now() + 60_000)).all()).toEqual([1, 2, 3]);

      const notices: Array<[unknown, unknown]> = [];
      expect(
        lazy.takeUntilTimeout(new Date(Date.now() - 1000), (value, key) => notices.push([value, key])).all()
      ).toEqual([]);
      expect(notices).toEqual([[undefined, undefined]]);
    });

    it('reduce and reduceSpread stream the carry', () => {
      expect(LazyCollection.from([1, 2, 3]).reduce<number>((carry, value) => carry + value)).toBe(6);
      expect(LazyCollection.from([1, 2, 3]).reduce<number>((carry, value) => carry + value, 10)).toBe(16);
      expect(LazyCollection.empty<number>().reduce<number>((carry, value) => carry + value)).toBeUndefined();
      expect(LazyCollection.from([1, 2, 3]).reduce<number>((carry, value, key) => carry + value + Number(key), 0)).toBe(
        9
      );

      const [sum, count] = LazyCollection.from([1, 2, 3]).reduceSpread(
        (total: number, seen: number, value: number) => [total + value, seen + 1] as [number, number],
        0,
        0
      );
      expect([sum, count]).toEqual([6, 3]);
      expect(() => LazyCollection.from([1]).reduceSpread(() => 5 as unknown as number[], 0)).toThrow(
        /expects reducer to return an array/
      );
    });

    it('sum, avg, min and max pull straight through the stream', () => {
      const lazy = LazyCollection.from(USERS);

      expect(LazyCollection.from([1, 2, 3]).sum()).toBe(6);
      expect(lazy.sum('age')).toBe(90);
      expect(lazy.sum((user) => user.age * 2)).toBe(180);
      expect(LazyCollection.from([1, 2]).avg()).toBe(1.5);
      expect(LazyCollection.empty().avg()).toBe(0);
      expect(lazy.avg('age')).toBe(30);
      expect(lazy.min('age')).toBe(25);
      expect(lazy.max('age')).toBe(35);
      expect(LazyCollection.empty().min()).toBeUndefined();
    });

    it('contains, some and every short-circuit the stream', () => {
      const pulled = { count: 0 };
      const lazy = LazyCollection.from(USERS);

      expect(lazy.contains(25 as any)).toBe(false);
      expect(lazy.contains(USERS[0])).toBe(true);
      expect(lazy.contains((user: UserRecord) => user.age > 34)).toBe(true);
      expect(lazy.contains([USERS[0], USERS[1]])).toBe(true);
      expect(lazy.some((user: UserRecord) => user.name === 'Ben')).toBe(true);
      expect(lazy.every((user) => user.age >= 25)).toBe(true);
      expect(lazy.every('age', '>', 26)).toBe(false);
      expect(lazy.every('role')).toBe(true);

      expect(LazyCollection.make(() => endless(pulled)).contains(3)).toBe(true);
      expect(pulled.count).toBe(3);
    });

    it('isEmpty, isNotEmpty, count and all', () => {
      const lazy = LazyCollection.from([1, 2, 3]);

      expect(lazy.isEmpty()).toBe(false);
      expect(lazy.isNotEmpty()).toBe(true);
      expect(lazy.count()).toBe(3);
      expect(LazyCollection.empty().isEmpty()).toBe(true);
      expect(lazy.all()).toEqual([1, 2, 3]);
    });

    it('collect, toArray and jsonSerialize', () => {
      const lazy = LazyCollection.from([collect([1]), collect([2])]);

      const eager = lazy.collect();
      expect(eager).toBeInstanceOf(Collection);
      expect(eager.all()).toEqual([collect([1]), collect([2])]);

      expect(LazyCollection.from([[1], 2]).toArray()).toEqual([[1], 2]);
      expect(
        LazyCollection.from([collect([1]), 2])
          .map((value) => value)
          .toArray()
      ).toEqual([[1], 2]);
      expect(LazyCollection.from([1, 2]).jsonSerialize()).toEqual([1, 2]);
      expect(JSON.stringify(LazyCollection.from([1, 2]))).toBe('[1,2]');
    });

    it('for..of iterates values and Symbol.asyncIterator drains the same stream shape', async () => {
      const seen: number[] = [];
      for (const value of LazyCollection.from([1, 2, 3])) {
        seen.push(value);
      }
      expect(seen).toEqual([1, 2, 3]);

      const asyncSeen: number[] = [];
      for await (const value of LazyCollection.from([1, 2, 3])) {
        asyncSeen.push(value);
      }
      expect(asyncSeen).toEqual([1, 2, 3]);
    });
  });

  // -------------------------------------------------------------------------
  // Async sources
  // -------------------------------------------------------------------------

  describe('async sources', () => {
    it('fromAsync drains a paged async generator lazily', async () => {
      let fetched = 0;

      const lazy = LazyCollection.fromAsync(async function* (): AsyncGenerator<number> {
        for (const page of [1, 2, 3]) {
          fetched++;
          yield page * 10;
          yield page * 10 + 1;
        }
      });

      expect(await lazy.takeAsync(3).allAsync()).toEqual([10, 11, 20]);
      expect(fetched).toBe(2);
    });

    it('eachAsync stops when the callback returns false', async () => {
      const pulled: number[] = [];

      await LazyCollection.fromAsync(
        (async function* (): AsyncGenerator<number> {
          let next = 1;
          while (true) {
            yield next++;
          }
        })()
      ).eachAsync((value) => {
        pulled.push(value);

        return value < 3;
      });

      expect(pulled).toEqual([1, 2, 3]);
    });

    it('mapAsync and filterAsync chain on async streams', async () => {
      const lazy = LazyCollection.fromAsync(async function* (): AsyncGenerator<number> {
        yield 1;
        yield 2;
        yield 3;
        yield 4;
      });

      const doubled = lazy.mapAsync((value) => value * 2).filterAsync((value) => value > 4);

      expect(await doubled.allAsync()).toEqual([6, 8]);
      expect((await doubled.collectAsync()).all()).toEqual([6, 8]);
    });

    it('sync operators on an async-backed collection explain themselves', () => {
      const lazy = LazyCollection.fromAsync(
        (async function* (): AsyncGenerator<number> {
          yield 1;
        })()
      );

      expect(() => lazy.all()).toThrow(/async source/);
      expect(() => lazy.map((value) => value).all()).toThrow(/async source/);
    });

    it('async streams honour cleanup on early termination', async () => {
      const closed: string[] = [];
      const lazy = LazyCollection.fromAsync(
        async function* (): AsyncGenerator<number> {
          try {
            let next = 1;
            while (true) {
              yield next++;
            }
          } finally {
            // the stream must close its resource even mid-flight
          }
        },
        () => closed.push('closed')
      );

      for await (const value of lazy.takeAsync(2)) {
        expect(value).toBeGreaterThan(0);
      }

      expect(closed).toEqual(['closed']);
    });

    it('a consumed async generator cannot be traversed again', async () => {
      const lazy = LazyCollection.fromAsync(
        (async function* (): AsyncGenerator<number> {
          yield 1;
        })()
      );

      expect(await lazy.allAsync()).toEqual([1]);
      await expect(lazy.allAsync()).rejects.toThrow(/already closed generator/);
    });
  });

  // -------------------------------------------------------------------------
  // Equivalence with the eager Collection
  // -------------------------------------------------------------------------

  describe('equivalence with Collection', () => {
    const datasets: Array<{ name: string; items: any[]; keyed?: Record<string, any> }> = [
      { name: 'numbers', items: [4, 2, 7, 2, 9, 1] },
      { name: 'mixed', items: [0, 1, '', '1', null, false, 2] },
      { name: 'records', items: USERS },
      { name: 'nested', items: [[1, 2], [3], 4, [5, [6]]] },
      { name: 'keyed', items: [], keyed: { b: 2, a: 1, c: 3 } },
    ];

    const cases: Array<{ name: string; lazy: (l: LazyCollection<any>) => any; eager: (c: Collection<any>) => any }> = [
      { name: 'map', lazy: (l) => l.map((v, k) => [k, v]), eager: (c) => c.map((v: any, k: number) => [k, v]) },
      { name: 'filter truthy', lazy: (l) => l.filter(), eager: (c) => c.filter() },
      { name: 'filter callback', lazy: (l) => l.filter((v) => Boolean(v)), eager: (c) => c.filter((v) => Boolean(v)) },
      {
        name: 'reject',
        lazy: (l) => l.reject((v) => typeof v === 'number'),
        eager: (c) => c.reject((v) => typeof v === 'number'),
      },
      { name: 'flatMap', lazy: (l) => l.flatMap((v) => [v, v]), eager: (c) => c.flatMap((v: any) => [v, v]) },
      { name: 'take 2', lazy: (l) => l.take(2), eager: (c) => c.take(2) },
      { name: 'take -2', lazy: (l) => l.take(-2), eager: (c) => c.take(-2) },
      { name: 'skip 2', lazy: (l) => l.skip(2), eager: (c) => c.skip(2) },
      { name: 'skip -1', lazy: (l) => l.skip(-1), eager: (c) => c.skip(-1) },
      { name: 'chunk 2', lazy: (l) => l.chunk(2), eager: (c) => c.chunk(2) },
      { name: 'chunk 2 preserveKeys', lazy: (l) => l.chunk(2, true), eager: (c) => c.chunk(2, true) },
      { name: 'collapse', lazy: (l) => l.collapse(), eager: (c) => c.collapse() },
      { name: 'flatten 1', lazy: (l) => l.flatten(1), eager: (c) => c.flatten(1) },
      { name: 'flatten', lazy: (l) => l.flatten(), eager: (c) => c.flatten() },
      { name: 'unique', lazy: (l) => l.unique(), eager: (c) => c.unique() },
      { name: 'unique strict', lazy: (l) => l.unique(undefined, true), eager: (c) => c.unique(undefined, true) },
      {
        name: 'sortBy',
        lazy: (l) => l.sortBy((v) => (v && (v as any).age) ?? v),
        eager: (c) => c.sortBy((v: any) => (v && v.age) ?? v),
      },
      { name: 'sortByDesc', lazy: (l) => l.sortByDesc('name'), eager: (c) => c.sortByDesc('name') },
      { name: 'sort', lazy: (l) => l.sort(), eager: (c) => c.sort() },
      { name: 'groupBy', lazy: (l) => l.groupBy('role'), eager: (c) => c.groupBy('role') },
      { name: 'keyBy', lazy: (l) => l.keyBy('name'), eager: (c) => c.keyBy('name') },
      { name: 'pluck', lazy: (l) => l.pluck('name'), eager: (c) => c.pluck('name') },
      { name: 'pluck keyed', lazy: (l) => l.pluck('age', 'name'), eager: (c) => c.pluck('age', 'name') },
      {
        name: 'where callback',
        lazy: (l) => l.where((v) => Boolean(v)),
        eager: (c) => c.where((v: any) => Boolean(v)),
      },
      { name: 'where key value', lazy: (l) => l.where('role', 'user'), eager: (c) => c.where('role', 'user') },
      { name: 'where operator', lazy: (l) => l.where('age', '>', 26), eager: (c) => c.where('age', '>', 26) },
      {
        name: 'whereIn',
        lazy: (l) => l.whereIn('name', ['Anna', 'Ben']),
        eager: (c) => c.whereIn('name', ['Anna', 'Ben']),
      },
      {
        name: 'whereNotIn',
        lazy: (l) => l.whereNotIn('name', ['Anna']),
        eager: (c) => c.whereNotIn('name', ['Anna']),
      },
      { name: 'first', lazy: (l) => l.first(), eager: (c) => c.first() },
      {
        name: 'first callback',
        lazy: (l) => l.first((v) => typeof v === 'number' && v > 2),
        eager: (c) => c.first((v) => typeof v === 'number' && v > 2),
      },
      { name: 'last', lazy: (l) => l.last(), eager: (c) => c.last() },
      { name: 'firstWhere', lazy: (l) => l.firstWhere('role', 'admin'), eager: (c) => c.firstWhere('role', 'admin') },
      {
        name: 'reduce',
        lazy: (l) => l.reduce((carry, v) => `${carry}|${String(v)}`),
        eager: (c) => c.reduce((carry: any, v: any) => `${carry}|${String(v)}`),
      },
      {
        name: 'reduce initial',
        lazy: (l) => l.reduce((carry, v) => (carry as any) + (v ?? 0), 0),
        eager: (c) => c.reduce((carry: number, v: any) => carry + (v ?? 0), 0),
      },
      { name: 'sum', lazy: (l) => l.sum('age'), eager: (c) => c.sum('age') },
      { name: 'avg', lazy: (l) => l.avg('age'), eager: (c) => c.avg('age') },
      { name: 'min', lazy: (l) => l.min('age'), eager: (c) => c.min('age') },
      { name: 'max', lazy: (l) => l.max('age'), eager: (c) => c.max('age') },
      { name: 'contains value', lazy: (l) => l.contains(2), eager: (c) => c.contains(2) },
      {
        name: 'contains callback',
        lazy: (l) => l.contains((v: any) => v === 'a'),
        eager: (c) => c.contains((v: any) => v === 'a'),
      },
      { name: 'contains array', lazy: (l) => l.contains([1, 2]), eager: (c) => c.contains([1, 2]) },
      { name: 'concat', lazy: (l) => l.concat([8, 9]), eager: (c) => c.concat([8, 9]) },
      { name: 'merge list', lazy: (l) => l.merge([8, 9]), eager: (c) => c.merge([8, 9]) },
      { name: 'count', lazy: (l) => l.count(), eager: (c) => c.count() },
      { name: 'isEmpty', lazy: (l) => l.isEmpty(), eager: (c) => c.isEmpty() },
      { name: 'toArray', lazy: (l) => l.toArray(), eager: (c) => c.toArray() },
      { name: 'jsonSerialize', lazy: (l) => l.jsonSerialize(), eager: (c) => c.jsonSerialize() },
      { name: 'all', lazy: (l) => l.all(), eager: (c) => c.all() },
      {
        name: 'mapWithKeys',
        lazy: (l) => l.mapWithKeys((v, k) => [`k${String(k)}`, v]),
        eager: (c) => c.mapWithKeys((v: any, k: CollectionKey) => [`k${String(k)}`, v] as any),
      },
      { name: 'collect', lazy: (l) => l.collect(), eager: (c) => c },
    ];

    for (const dataset of datasets) {
      describe(`against the ${dataset.name} dataset`, () => {
        for (const testCase of cases) {
          it(`${testCase.name} returns the same values as Collection`, () => {
            const lazy = dataset.keyed ? LazyCollection.from(dataset.keyed) : LazyCollection.from(dataset.items);
            const eager = dataset.keyed ? collect(dataset.keyed) : collect(dataset.items);

            const outcome = (produce: () => unknown) => {
              try {
                return { value: snapshot(produce()) };
              } catch (error) {
                return { threw: (error as Error).message };
              }
            };

            expect(outcome(() => testCase.lazy(lazy))).toEqual(outcome(() => testCase.eager(eager)));
          });
        }
      });
    }
  });
});
