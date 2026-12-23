/**
 * LazyCollection Class
 *
 * A memory-efficient enumerable mirroring Illuminate\Support\LazyCollection:
 * values are produced by a generator as they are pulled, never materialized up
 * front, so infinite or very large sources can be chained (`take`, `first`,
 * `chunk`, ...) without ever consuming more than the consumer asks for.
 *
 * The fluent chaining conventions, callback semantics ((value, key)), key
 * normalization and comparison rules are the ones `Collection` defines - this
 * class shares its helpers rather than restating them, so for finite inputs
 * every shared operator yields the same values as `Collection`.
 *
 * Sources are pull-once by default: a generator handed to the collection is a
 * one-shot stream and re-iterating it throws, pointing at `remember()`, which
 * caches values as they are pulled so repeated iteration is safe. An optional
 * cleanup callback runs exactly once per pass whenever the source iterator
 * completes, is terminated early (break / return / an operator stopping), or
 * raises an error.
 *
 * Asynchronous sources (the query builder's `lazy()` paging, for example) are
 * supported through `fromAsync` and the `*Async` helpers; the synchronous
 * operators on an async-backed collection raise a descriptive error instead of
 * silently stalling.
 */

import type { CollectionKey, KeyOrCallback } from './Collection';
import { Collection } from './Collection';

/**
 * One position in a lazy stream: a collection key paired with its value.
 */
export type LazyEntry<T = any> = [CollectionKey, T];

/**
 * Anything a LazyCollection can be built from synchronously: an array, a
 * record, a Collection, another LazyCollection, an iterable or generator (which
 * is then one-shot), or a generator function that is called again on each
 * rewound iteration.
 */
export type LazySource<T = any> =
  | null
  | readonly T[]
  | Iterable<T>
  | (() => Iterable<T>)
  | Collection<T>
  | Readonly<Record<string, T>>
  | LazyCollection<T>;

/**
 * Thrown by `sole()` and `firstOrFail()` when nothing matches.
 * Laravel: Illuminate\Support\ItemNotFoundException
 */
export class ItemNotFoundException extends Error {
  constructor(message = 'Item not found.') {
    super(message);
    this.name = 'ItemNotFoundException';
  }
}

/**
 * Thrown by `sole()` when more than one item matches.
 * Laravel: Illuminate\Support\MultipleItemsFoundException
 */
export class MultipleItemsFoundException extends Error {
  constructor(message = 'Multiple items from the collection were found.') {
    super(message);
    this.name = 'MultipleItemsFoundException';
  }
}

const CONSUMED_MESSAGE =
  'Cannot traverse an already closed generator - the one-shot source of this LazyCollection has already been consumed. Call remember() on it to cache the values for safe re-iteration.';

const ASYNC_SOURCE_MESSAGE =
  'This LazyCollection is backed by an async source. Consume it with for-await, or use getAsyncIterator(), allAsync(), collectAsync(), eachAsync(), takeAsync(), mapAsync() and filterAsync().';

/**
 * Whether the candidate is an already-started iterator (generator, async
 * generator, manual iterator) rather than a replayable iterable.
 */
function isIteratorLike(candidate: any): boolean {
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof candidate.next === 'function' &&
    (typeof candidate[Symbol.iterator] === 'function' || typeof candidate[Symbol.asyncIterator] === 'function')
  );
}

/**
 * Whether the candidate can only be traversed asynchronously.
 */
function isAsyncIterableOnly(candidate: any): boolean {
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof candidate[Symbol.asyncIterator] === 'function' &&
    typeof candidate[Symbol.iterator] !== 'function'
  );
}

/**
 * The output key for an entry kept by a filtering operator: Collection
 * re-indexes numeric keys densely (array pushes) while string keys survive in
 * insertion order, so the stream mirrors that exactly. Callers bump the
 * position counter only for numeric keys.
 */
function keptKey(key: CollectionKey, position: number): CollectionKey {
  return typeof key === 'number' ? position : key;
}

/**
 * Pair a stream of plain values with auto-incrementing keys, the way a PHP
 * generator that yields without explicit keys enumerates.
 */
function* valueEntries<T>(values: Iterable<T>): Generator<LazyEntry<T>, void, unknown> {
  let key = 0;

  for (const value of values) {
    yield [key++, value];
  }
}

/**
 * Pair a stream of plain async values with auto-incrementing keys.
 */
async function* asyncValueEntries<T>(
  values: AsyncIterable<T> | Iterable<T>
): AsyncGenerator<LazyEntry<T>, void, unknown> {
  let key = 0;

  for await (const value of values as AsyncIterable<T>) {
    yield [key++, value];
  }
}

/**
 * Wrap a cleanup callback so it runs at most once.
 */
function runOnce(fn: () => void): () => void {
  let done = false;

  return () => {
    if (!done) {
      done = true;
      fn();
    }
  };
}

/**
 * Run the cleanup callback at most once when the pass ends, whichever way it
 * ends: completion, early termination (return/break) or a thrown error.
 */
function* withCleanup<T>(iterator: Iterator<T>, cleanup?: () => void): Generator<T, void, unknown> {
  const close = cleanup ? runOnce(cleanup) : () => {};

  try {
    yield* iterator as unknown as Iterable<T>;
  } finally {
    close();
  }
}

/**
 * Async counterpart of withCleanup.
 */
async function* withAsyncCleanup<T>(
  iterator: AsyncIterator<T>,
  cleanup?: () => void
): AsyncGenerator<T, void, unknown> {
  const close = cleanup ? runOnce(cleanup) : () => {};

  try {
    yield* iterator as unknown as AsyncIterable<T>;
  } finally {
    close();
  }
}

/**
 * The values of a nested array / Collection / LazyCollection, or null when the
 * item is not iterable as a list (collapse and flatten share this probe).
 */
function listValues(value: any): any[] | null {
  if (value instanceof Collection) {
    return value.all();
  }

  if (value instanceof LazyCollection) {
    return value.all();
  }

  if (Array.isArray(value)) {
    return value;
  }

  return null;
}

/**
 * Fill a chunk Collection from buffered entries with the exact key semantics
 * of Collection::chunk / newCollectionFromEntries: numeric keys are pushed
 * densely, string keys are kept when requested.
 */
function fillChunk<T>(chunk: Collection<T>, entries: LazyEntry<T>[], preserveKeys: boolean): Collection<T> {
  for (const [key, value] of entries) {
    if (preserveKeys && typeof key === 'string') {
      chunk.put(key, value);
    } else {
      chunk.push(value);
    }
  }

  return chunk;
}

/**
 * Busy-wait until the deadline, mirroring PHP's usleep: Node has no synchronous
 * sleep, and Laravel's sub-second LazyCollection::throttle busy-waits too.
 */
function sleepUntil(endAt: number): void {
  while (Date.now() < endAt) {
    // spin
  }
}

export class LazyCollection<T = any> {
  /**
   * Factory opening one pass over the entry stream (sync mode)
   */
  protected openSyncStream: (() => Iterator<LazyEntry<T>>) | null = null;

  /**
   * Factory opening one pass over the entry stream (async mode)
   */
  protected openAsyncStream: (() => AsyncIterator<LazyEntry<T>>) | null = null;

  /**
   * Cleanup callback attached to this collection's source
   */
  protected cleanupCallback: (() => void) | undefined;

  /**
   * Create a new lazy collection from the given source
   */
  constructor(source: LazySource<T> = null, cleanup?: () => void) {
    this.cleanupCallback = cleanup;

    if (source === null || source === undefined) {
      this.openSyncStream = () => ([] as LazyEntry<T>[])[Symbol.iterator]();
    } else if (source instanceof LazyCollection) {
      // Bridge to the upstream stream so its one-shot guard and cleanup stay
      // in charge; re-opening here re-runs the upstream generator function.
      const upstream = source as LazyCollection<T>;

      if (upstream.openAsyncStream) {
        this.openAsyncStream = () => upstream.getAsyncIterator();
      } else {
        this.openSyncStream = () => upstream.getIterator();
      }
    } else if (source instanceof Collection) {
      // Keep the keyed entries a Collection stores, not just its array slots.
      const keys = source.keys().all() as CollectionKey[];
      const values = source.all();
      const pairs: LazyEntry<T>[] = keys.map((key, index) => [key, values[index]]);
      this.openSyncStream = () => pairs[Symbol.iterator]();
    } else if (typeof source === 'function') {
      const factory = source as () => Iterable<T>;
      this.openSyncStream = () => {
        const produced = factory();

        if (isAsyncIterableOnly(produced)) {
          throw new Error(ASYNC_SOURCE_MESSAGE);
        }

        return valueEntries(produced);
      };
    } else if (Array.isArray(source)) {
      const items = source as readonly T[];
      this.openSyncStream = () => valueEntries(items);
    } else if (isIteratorLike(source)) {
      // A generator (or async generator) object is a one-shot stream: rewinding
      // it would silently come up empty, so refuse loudly.
      let started = false;

      if (isAsyncIterableOnly(source)) {
        const iterator = source as unknown as AsyncIterable<T>;

        this.openAsyncStream = () => {
          if (started) {
            throw new Error(CONSUMED_MESSAGE);
          }

          started = true;

          return asyncValueEntries(iterator);
        };
      } else {
        const iterator = source as Iterable<T>;

        this.openSyncStream = () => {
          if (started) {
            throw new Error(CONSUMED_MESSAGE);
          }

          started = true;

          return valueEntries(iterator);
        };
      }
    } else if (isAsyncIterableOnly(source)) {
      const iterable = source as unknown as AsyncIterable<T>;
      this.openAsyncStream = () => asyncValueEntries(iterable);
    } else if (typeof (source as any)[Symbol.iterator] === 'function') {
      const iterable = source as Iterable<T>;
      this.openSyncStream = () => valueEntries(iterable);
    } else if (typeof source === 'object') {
      // Plain records keep their keys, the way the Collection constructor does.
      const record = source as Readonly<Record<string, T>>;
      const pairs: LazyEntry<T>[] = Object.keys(record).map((key) => [Collection.normalizeKey(key), record[key]]);
      this.openSyncStream = () => pairs[Symbol.iterator]();
    } else {
      throw new TypeError('LazyCollection sources must be an iterable, a generator function, a record or null.');
    }
  }

  // ---------------------------------------------------------------------------
  // Factories
  // ---------------------------------------------------------------------------

  /**
   * Create a new lazy collection from the given source
   * Laravel: LazyCollection::make()
   */
  static make<R = any>(source: LazySource<R> = null, cleanup?: () => void): LazyCollection<R> {
    const Ctor = this as unknown as new (source?: LazySource<R>, cleanup?: () => void) => LazyCollection<R>;

    return new Ctor(source, cleanup);
  }

  /**
   * Wrap an array, record, Collection or iterable in a lazy collection
   *
   * Records keep their keys; everything else enumerates as values.
   */
  static from<R = any>(
    items: LazySource<R> | Record<string, R> | AsyncIterable<R> = null,
    cleanup?: () => void
  ): LazyCollection<R> {
    const Ctor = this as unknown as new (source?: LazySource<R>, cleanup?: () => void) => LazyCollection<R>;

    if (items instanceof LazyCollection) {
      return items as unknown as LazyCollection<R>;
    }

    if (isAsyncIterableOnly(items)) {
      return this.fromAsync(items as unknown as AsyncIterable<R>, cleanup);
    }

    return new Ctor(items as LazySource<R>, cleanup);
  }

  /**
   * Create a new lazy collection from a stream of [key, value] entries
   *
   * This is the JavaScript stand-in for PHP's `yield $key => $value`: streams
   * that must carry keys through the chain start here.
   */
  static fromEntries<R = any>(
    entries: Iterable<LazyEntry<R>> | (() => Iterable<LazyEntry<R>>),
    cleanup?: () => void
  ): LazyCollection<R> {
    const Ctor = this as unknown as { new (): LazyCollection<R> };
    const instance = new Ctor();

    instance.openSyncStream =
      typeof entries === 'function'
        ? () => (entries as () => Iterable<LazyEntry<R>>)()[Symbol.iterator]()
        : () => (entries as Iterable<LazyEntry<R>>)[Symbol.iterator]();
    instance.cleanupCallback = cleanup;

    return instance;
  }

  /**
   * Create a new lazy collection backed by an async iterable or async
   * generator function
   *
   * Values are pulled per `await`, so nothing - database pages included - is
   * fetched until the consumer asks for it.
   */
  static fromAsync<R = any>(
    source: AsyncIterable<R> | Iterable<R> | (() => AsyncIterable<R> | Iterable<R>),
    cleanup?: () => void
  ): LazyCollection<R> {
    const Ctor = this as unknown as { new (): LazyCollection<R> };
    const instance = new Ctor();
    instance.cleanupCallback = cleanup;

    if (typeof source === 'function') {
      const factory = source as () => AsyncIterable<R> | Iterable<R>;
      instance.openAsyncStream = () => asyncValueEntries(factory());
    } else if (isIteratorLike(source)) {
      const iterator = source as AsyncIterable<R>;
      let started = false;

      instance.openAsyncStream = () => {
        if (started) {
          throw new Error(CONSUMED_MESSAGE);
        }

        started = true;

        return asyncValueEntries(iterator);
      };
    } else {
      const iterable = source as AsyncIterable<R>;
      instance.openAsyncStream = () => asyncValueEntries(iterable);
    }

    return instance;
  }

  /**
   * Create a new lazy collection with no items
   */
  static empty<R = any>(): LazyCollection<R> {
    const Ctor = this as unknown as new (source?: LazySource<R>, cleanup?: () => void) => LazyCollection<R>;

    return new Ctor(null);
  }

  /**
   * Create a lazy collection of numbers within an inclusive range
   *
   * The values stream from a generator, so `range(1, Number.MAX_SAFE_INTEGER)`
   * is perfectly lazy until something tries to drain it.
   */
  static range(from: number, to: number, step = 1): LazyCollection<number> {
    const Ctor = this as unknown as new (source?: LazySource<number>, cleanup?: () => void) => LazyCollection<number>;
    const increment = Math.max(Math.abs(step), 1);

    return new Ctor(function* () {
      if (from <= to) {
        for (let value = from; value <= to; value += increment) {
          yield value;
        }
      } else {
        for (let value = from; value >= to; value -= increment) {
          yield value;
        }
      }
    });
  }

  /**
   * Create a lazy collection by invoking the callback a given number of times
   */
  static times<R = number>(number: number, callback?: (index: number) => R): LazyCollection<R> {
    const Ctor = this as unknown as new (source?: LazySource<R>, cleanup?: () => void) => LazyCollection<R>;
    const length = Math.max(number, 0);

    return new Ctor(function* () {
      for (let index = 1; index <= length; index++) {
        yield callback ? callback(index) : (index as unknown as R);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Iteration
  // ---------------------------------------------------------------------------

  /**
   * Open one pass over the collection as [key, value] entries
   * Laravel: LazyCollection::getIterator()
   */
  getIterator(): IterableIterator<LazyEntry<T>> {
    if (this.openAsyncStream) {
      throw new Error(ASYNC_SOURCE_MESSAGE);
    }

    const opener = this.openSyncStream;

    if (!opener) {
      throw new Error('This LazyCollection has no source stream attached.');
    }

    return withCleanup(opener(), this.cleanupCallback);
  }

  /**
   * Iterate the collection's values
   */
  [Symbol.iterator](): IterableIterator<T> {
    const entries = this.getIterator();

    return (function* (): Generator<T, void, unknown> {
      for (const [, value] of entries) {
        yield value;
      }
    })();
  }

  /**
   * Open one pass over the collection's entries asynchronously
   *
   * Works for sync sources too, so `for await ... of` always functions.
   */
  getAsyncIterator(): AsyncIterableIterator<LazyEntry<T>> {
    if (this.openAsyncStream) {
      return withAsyncCleanup(this.openAsyncStream(), this.cleanupCallback);
    }

    const entries = this.getIterator();

    return (async function* (): AsyncGenerator<LazyEntry<T>, void, unknown> {
      yield* entries;
    })();
  }

  /**
   * Iterate the collection's values asynchronously
   */
  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    const entries = this.getAsyncIterator();

    return (async function* (): AsyncGenerator<T, void, unknown> {
      for await (const [, value] of entries) {
        yield value;
      }
    })();
  }

  /**
   * Build a derived lazy collection from an entry-stream factory, preserving
   * the concrete class
   */
  protected spawn<R>(makeStream: () => Iterator<LazyEntry<R>>): LazyCollection<R> {
    const Ctor = this.constructor as unknown as { new (): LazyCollection<R> };
    const instance = new Ctor();
    instance.openSyncStream = makeStream;

    return instance;
  }

  /**
   * Async counterpart of spawn
   */
  protected spawnAsync<R>(makeStream: () => AsyncIterator<LazyEntry<R>>): LazyCollection<R> {
    const Ctor = this.constructor as unknown as { new (): LazyCollection<R> };
    const instance = new Ctor();
    instance.openAsyncStream = makeStream;

    return instance;
  }

  // ---------------------------------------------------------------------------
  // Shared where/equality semantics (Collection conventions)
  // ---------------------------------------------------------------------------

  /**
   * Build the predicate behind where/sole/firstOrFail/every, with the
   * callback-vs-key argument handling Collection::where uses
   */
  protected wherePredicate(
    keyOrCallback: KeyOrCallback<T>,
    operator?: any,
    value?: any
  ): (value: T, key: CollectionKey) => unknown {
    if (typeof keyOrCallback === 'function') {
      return keyOrCallback as (value: T, key: CollectionKey) => unknown;
    }

    const comparison = value !== undefined ? value : operator;
    const resolvedOperator = value !== undefined ? String(operator) : '=';

    return (item: T, key: CollectionKey) =>
      Collection.compare(resolvedOperator, Collection.extract(item, keyOrCallback, key), comparison);
  }

  /**
   * Equality check against a fixed value, the way takeUntil/skipWhile resolve
   * non-callable arguments
   */
  protected equality(needle: any): (value: T, key: CollectionKey) => boolean {
    return (value: T) => value === needle;
  }

  /**
   * Negate a predicate
   */
  protected negate(callback: (value: T, key: CollectionKey) => unknown): (value: T, key: CollectionKey) => boolean {
    return (value: T, key: CollectionKey) => !callback(value, key);
  }

  /**
   * Resolve a takeUntil/skipWhile-style argument to a predicate
   */
  protected toPredicate(
    value: T | ((value: T, key: CollectionKey) => unknown)
  ): (value: T, key: CollectionKey) => unknown {
    return typeof value === 'function' ? (value as (value: T, key: CollectionKey) => unknown) : this.equality(value);
  }

  // ---------------------------------------------------------------------------
  // Mapping and filtering
  // ---------------------------------------------------------------------------

  /**
   * Run a map over each item, preserving the stream keys
   */
  map<U>(callback: (value: T, key: CollectionKey) => U): LazyCollection<U> {
    const self = this;

    return this.spawn(function* () {
      for (const [key, value] of self.getIterator()) {
        yield [key, callback(value, key)] as LazyEntry<U>;
      }
    });
  }

  /**
   * Run an associative map over each item
   *
   * The callback returns a single [key, value] pair, or an array of such pairs,
   * mirroring PHP's `yield from $callback($value, $key)`.
   */
  mapWithKeys(callback: (value: T, key: CollectionKey) => LazyEntry<any> | Array<LazyEntry<any>>): LazyCollection<any> {
    const self = this;

    return this.spawn(function* () {
      for (const [key, value] of self.getIterator()) {
        const result = callback(value, key);
        const pairs: LazyEntry<any>[] =
          Array.isArray(result) && Array.isArray(result[0])
            ? (result as Array<LazyEntry<any>>)
            : [result as LazyEntry<any>];

        for (const pair of pairs) {
          yield [Collection.normalizeKey(pair[0]), pair[1]];
        }
      }
    });
  }

  /**
   * Map each item into a new class instance
   */
  mapInto<R>(ctor: new (value: T, key: CollectionKey) => R): LazyCollection<R> {
    return this.map((value, key) => new ctor(value, key));
  }

  /**
   * Run a map over each nested chunk, spreading the values into the callback
   */
  mapSpread<R>(callback: (...args: any[]) => R): LazyCollection<R> {
    return this.map((value, key) => {
      const parts = listValues(value);

      return callback(...(parts === null ? [value] : parts), key);
    });
  }

  /**
   * Run a filter over each item, preserving the stream keys
   *
   * Without a callback the truthy values are kept, like Collection::filter.
   */
  filter(predicate?: (value: T, key: CollectionKey) => unknown): LazyCollection<T> {
    const self = this;
    const callback = predicate ? predicate : (value: T) => Boolean(value);

    return this.spawn(function* () {
      let position = 0;

      for (const [key, value] of self.getIterator()) {
        if (callback(value, key)) {
          yield [keptKey(key, position), value];

          if (typeof key === 'number') {
            position++;
          }
        }
      }
    });
  }

  /**
   * Reject items by the given callback, keeping the original keys
   */
  reject(predicate: (value: T, key: CollectionKey) => unknown): LazyCollection<T> {
    return this.filter((value, key) => !predicate(value, key));
  }

  /**
   * Map the collection and then collapse one level of arrays / collections
   */
  flatMap<U>(
    callback: (value: T, key: CollectionKey) => U | readonly U[] | Collection<U> | LazyCollection<U>
  ): LazyCollection<U> {
    const self = this;

    return this.spawn(function* () {
      let key = 0;

      for (const [, value] of self.getIterator()) {
        const mapped = callback(value, key);
        const nested = listValues(mapped);

        if (nested === null) {
          yield [key++, mapped] as LazyEntry<U>;
        } else {
          for (const item of nested) {
            yield [key++, item] as LazyEntry<U>;
          }
        }
      }
    });
  }

  /**
   * Iterate over the collection items; returning false stops iteration
   *
   * This drives the generator to completion (or to the stop) and returns the
   * collection itself, matching Collection::each.
   */
  each(callback: (value: T, key: CollectionKey) => unknown): this {
    for (const [key, value] of this.getIterator()) {
      if (callback(value, key) === false) {
        break;
      }
    }

    return this;
  }

  /**
   * Execute a callback over each nested chunk of items
   */
  eachSpread(callback: (...args: any[]) => unknown): this {
    return this.each((value, key) => {
      const parts = listValues(value);

      return callback(...(parts === null ? [value] : parts), key);
    });
  }

  /**
   * Pass each item to the given callback as it is pulled, passing it through
   */
  tapEach(callback: (value: T, key: CollectionKey) => unknown): LazyCollection<T> {
    const self = this;

    return this.spawn(function* () {
      for (const [key, value] of self.getIterator()) {
        callback(value, key);
        yield [key, value];
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Taking and skipping
  // ---------------------------------------------------------------------------

  /**
   * Take the first (or, when negative, the last) n items
   *
   * A positive limit pulls no more than n values from the source; a negative
   * one keeps only a fixed ring of the last n, so even endless streams stay
   * memory-bounded.
   */
  take(limit: number): LazyCollection<T> {
    const self = this;

    if (limit < 0) {
      const size = Math.abs(limit);

      return this.spawn(function* () {
        const ring: LazyEntry<T>[] = [];
        let position = 0;
        let wrapped = false;

        for (const entry of self.getIterator()) {
          if (position === size) {
            position = 0;
            wrapped = true;
          }

          ring[position++] = entry;
        }

        const total = wrapped ? size : position;
        let out = 0;

        for (let index = 0; index < total; index++) {
          const [key, value] = ring[wrapped ? (position + index) % size : index];
          yield [keptKey(key, out), value];

          if (typeof key === 'number') {
            out++;
          }
        }
      });
    }

    if (limit === 0) {
      return this.spawnEmpty();
    }

    return this.spawn(function* () {
      let remaining = limit;
      let out = 0;

      for (const [key, value] of self.getIterator()) {
        yield [keptKey(key, out), value];

        if (typeof key === 'number') {
          out++;
        }

        remaining--;

        if (remaining === 0) {
          break;
        }
      }
    });
  }

  /**
   * Alias for take
   */
  limit(limit: number): LazyCollection<T> {
    return this.take(limit);
  }

  /**
   * Take items until the given value or truth test is met (exclusive)
   */
  takeUntil(value: T | ((value: T, key: CollectionKey) => unknown)): LazyCollection<T> {
    const self = this;
    const callback = this.toPredicate(value);

    return this.spawn(function* () {
      let position = 0;

      for (const [key, item] of self.getIterator()) {
        if (callback(item, key)) {
          break;
        }

        yield [keptKey(key, position), item];

        if (typeof key === 'number') {
          position++;
        }
      }
    });
  }

  /**
   * Take items while the given value or truth test holds
   */
  takeWhile(value: T | ((value: T, key: CollectionKey) => unknown)): LazyCollection<T> {
    return this.takeUntil(this.negate(this.toPredicate(value)));
  }

  /**
   * Take items until a point in time, with an optional timeout callback
   */
  takeUntilTimeout(
    timeout: Date,
    callback?: (value: T | undefined, key: CollectionKey | undefined) => unknown
  ): LazyCollection<T> {
    const self = this;
    const deadline = timeout.getTime();

    return this.spawn(function* () {
      if (Date.now() >= deadline) {
        if (callback) {
          callback(undefined, undefined);
        }

        return;
      }

      for (const [key, value] of self.getIterator()) {
        yield [key, value];

        if (Date.now() >= deadline) {
          if (callback) {
            callback(value, key);
          }

          break;
        }
      }
    });
  }

  /**
   * Skip the first n items
   *
   * Negative counts address the tail of the stream and therefore materialize,
   * the way Collection::skip resolves a slice from the end.
   */
  skip(count: number): LazyCollection<T> {
    if (count < 1) {
      return count === 0 ? this.clone() : this.passthru((collection) => collection.skip(count));
    }

    const self = this;

    return this.spawn(function* () {
      let remaining = count;
      let position = 0;

      for (const [key, value] of self.getIterator()) {
        if (remaining > 0) {
          remaining--;
          continue;
        }

        yield [keptKey(key, position), value];

        if (typeof key === 'number') {
          position++;
        }
      }
    });
  }

  /**
   * Skip items until the given value or truth test is met, keeping the first
   * match, like Laravel's skipUntil
   */
  skipUntil(value: T | ((value: T, key: CollectionKey) => unknown)): LazyCollection<T> {
    return this.skipWhile(this.negate(this.toPredicate(value)));
  }

  /**
   * Skip items while the given value or truth test holds
   */
  skipWhile(value: T | ((value: T, key: CollectionKey) => unknown)): LazyCollection<T> {
    const self = this;
    const callback = this.toPredicate(value);

    return this.spawn(function* () {
      let skipping = true;
      let position = 0;

      for (const [key, value] of self.getIterator()) {
        if (skipping) {
          if (callback(value, key)) {
            continue;
          }

          skipping = false;
        }

        yield [keptKey(key, position), value];

        if (typeof key === 'number') {
          position++;
        }
      }
    });
  }

  /**
   * Clone this collection's stream definition
   */
  protected clone(): LazyCollection<T> {
    const Ctor = this.constructor as unknown as { new (): LazyCollection<T> };
    const instance = new Ctor();
    instance.openSyncStream = this.openSyncStream;
    instance.openAsyncStream = this.openAsyncStream;
    instance.cleanupCallback = this.cleanupCallback;

    return instance;
  }

  // ---------------------------------------------------------------------------
  // Chunking
  // ---------------------------------------------------------------------------

  /**
   * Chunk the stream into Collections of the given size
   *
   * Only one chunk is buffered at a time. Chunks are eager Collections, which
   * is what Laravel hands back too and what keeps finite results identical to
   * Collection::chunk.
   */
  chunk(size: number, preserveKeys = false): LazyCollection<Collection<T>> {
    if (size < 1) {
      throw new Error('Size must be at least 1.');
    }

    const self = this;

    return this.spawn(function* () {
      let key = 0;

      for (const entries of self.chunkEntries(size)) {
        const chunk = fillChunk(new Collection<T>([]), entries, preserveKeys);

        yield [key++, chunk] as LazyEntry<Collection<T>>;
      }
    });
  }

  /**
   * Buffer the next chunk of entries, yielding one array per chunk
   */
  protected *chunkEntries(size: number): Generator<LazyEntry<T>[], void, unknown> {
    const iterator = this.getIterator();
    let buffer: LazyEntry<T>[] = [];

    for (const entry of iterator) {
      buffer.push(entry);

      if (buffer.length === size) {
        yield buffer;
        buffer = [];
      }
    }

    if (buffer.length > 0) {
      yield buffer;
    }
  }

  /**
   * Create chunks representing a sliding window over the stream
   */
  sliding(size = 2, step = 1): LazyCollection<Collection<T>> {
    if (size < 1) {
      throw new Error('Size must be at least 1.');
    }

    if (step < 1) {
      throw new Error('Step must be at least 1.');
    }

    const self = this;

    return this.spawn(function* () {
      const iterator = self.getIterator();
      let window: LazyEntry<T>[] = [];
      let skipping = 0;
      let key = 0;

      for (const entry of iterator) {
        if (skipping > 0) {
          skipping--;
          continue;
        }

        window.push(entry);

        if (window.length === size) {
          const chunk = fillChunk(new Collection<T>([]), window, true);

          yield [key++, chunk] as LazyEntry<Collection<T>>;

          window = window.slice(Math.min(step, size));

          if (step > size) {
            skipping = step - size;
          }
        }
      }
    });
  }

  /**
   * Chunk the stream while the callback keeps returning true for the next
   * value, starting a new chunk when it does not
   */
  chunkWhile(callback: (value: T, key: CollectionKey, chunk: Collection<T>) => unknown): LazyCollection<Collection<T>> {
    const self = this;

    return this.spawn(function* () {
      const iterator = self.getIterator();
      let entries: LazyEntry<T>[] = [];
      let key = 0;

      const flush = (): LazyEntry<Collection<T>> => {
        const chunk = fillChunk(new Collection<T>([]), entries, true);

        entries = [];

        return [key++, chunk] as LazyEntry<Collection<T>>;
      };

      const snapshot = (): Collection<T> => fillChunk(new Collection<T>([]), entries, true);

      for (const entry of iterator) {
        if (entries.length > 0 && !callback(entry[1], entry[0], snapshot())) {
          yield flush();
        }

        entries.push(entry);
      }

      if (entries.length > 0) {
        yield flush();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Re-iteration and caching
  // ---------------------------------------------------------------------------

  /**
   * Cache values as they're pulled so the stream can be re-iterated safely
   *
   * The first pass fills the cache; later passes replay cached entries and
   * only pull fresh values for whatever the earlier pass did not reach, so a
   * one-shot generator is never traversed twice.
   */
  remember(): LazyCollection<T> {
    const iterator = this.getIterator();
    const cache: LazyEntry<T>[] = [];
    let sourceDone = false;

    const Ctor = this.constructor as unknown as { new (): LazyCollection<T> };
    const instance = new Ctor();

    instance.openSyncStream = function* (): Generator<LazyEntry<T>, void, unknown> {
      for (let index = 0; ; index++) {
        if (index < cache.length) {
          yield cache[index];
          continue;
        }

        if (sourceDone) {
          break;
        }

        const step = iterator.next();

        if (step.done) {
          sourceDone = true;
          iterator.return?.();
          break;
        }

        cache.push(step.value);
        yield step.value;
      }
    };

    return instance;
  }

  /**
   * Pass the collection to the given callback and then return it
   */
  tap(callback: (collection: LazyCollection<T>) => unknown): this {
    callback(this);

    return this;
  }

  /**
   * Execute a callback if the given condition or truth test passes
   */
  when(
    condition: boolean | ((collection: LazyCollection<T>) => unknown),
    callback?: (collection: LazyCollection<T>) => any,
    defaultCallback?: (collection: LazyCollection<T>) => any
  ): any {
    const result = typeof condition === 'function' ? condition(this) : condition;

    if (result) {
      return callback ? callback(this) : this;
    }

    return defaultCallback ? defaultCallback(this) : this;
  }

  /**
   * Execute a callback unless the given condition or truth test passes
   */
  unless(
    condition: boolean | ((collection: LazyCollection<T>) => unknown),
    callback?: (collection: LazyCollection<T>) => any,
    defaultCallback?: (collection: LazyCollection<T>) => any
  ): any {
    const result = typeof condition === 'function' ? condition(this) : condition;

    if (!result) {
      return callback ? callback(this) : this;
    }

    return defaultCallback ? defaultCallback(this) : this;
  }

  /**
   * Release the values at most once per the given number of seconds
   *
   * Node has no synchronous sleep, so - exactly like Laravel's sub-second
   * throttle, which busy-waits on purpose - this spins the clock between
   * yields. Prefer tiny intervals.
   */
  throttle(seconds: number): LazyCollection<T> {
    const self = this;

    return this.spawn(function* () {
      const interval = seconds * 1000;

      for (const entry of self.getIterator()) {
        const fetchedAt = Date.now();

        yield entry;

        if (Date.now() - fetchedAt < interval) {
          sleepUntil(fetchedAt + interval);
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Combining streams
  // ---------------------------------------------------------------------------

  /**
   * Zip this collection's values with one or more other iterables
   *
   * The stream ends as soon as the shortest input does, so zipping an endless
   * generator with a finite list stops after that list.
   */
  zip(...others: Array<Iterable<any> | Collection<any> | LazyCollection<any>>): LazyCollection<any[]> {
    const self = this;

    return this.spawn(function* () {
      const main = self.getIterator();
      const streams = others.map((other) => LazyCollection.from(other)[Symbol.iterator]());
      let key = 0;

      try {
        while (true) {
          const paired: any[] = [];
          let ended = false;

          for (const stream of streams) {
            const current = stream.next();

            if (current.done) {
              ended = true;
              break;
            }

            paired.push(current.value);
          }

          if (ended) {
            break;
          }

          const step = main.next();

          if (step.done) {
            break;
          }

          yield [key++, [step.value[1], ...paired]] as LazyEntry<any[]>;
        }
      } finally {
        main.return?.();

        for (const stream of streams) {
          stream.return?.();
        }
      }
    });
  }

  /**
   * Concatenate values, arrays and collections onto the end of the stream
   *
   * Follows Collection::concat: arrays and collections are appended item by
   * item, anything else is appended as a single value.
   */
  concat(...items: Array<T | readonly T[] | Collection<T> | LazyCollection<T>>): LazyCollection<T> {
    const self = this;

    return this.spawn(function* () {
      let lastNumericKey = -1;

      for (const [key, value] of self.getIterator()) {
        if (typeof key === 'number') {
          lastNumericKey = Math.max(lastNumericKey, key);
        }

        yield [key, value];
      }

      let nextKey = lastNumericKey + 1;

      for (const item of items) {
        const nested = listValues(item);

        if (nested === null) {
          yield [nextKey++, item as T] as LazyEntry<T>;
        } else {
          for (const value of nested) {
            yield [nextKey++, value] as LazyEntry<T>;
          }
        }
      }
    });
  }

  /**
   * Merge the collection with the given items using array_merge semantics
   *
   * Keyed overwriting needs the full picture, so this materializes the
   * stream, the way Laravel's lazy merge passes through to Collection.
   */
  merge(items: T[] | Collection<T> | LazyCollection<T> | Readonly<Record<string, T>>): LazyCollection<T> {
    return this.passthru((collection) =>
      collection.merge(items instanceof LazyCollection ? items.collect() : (items as any))
    );
  }

  // ---------------------------------------------------------------------------
  // Searching and uniqueness
  // ---------------------------------------------------------------------------

  /**
   * Return only the unique items, by key or callback result
   *
   * The seen-set streams with the values, so unlike an eager unique() this
   * never buffers the (possibly endless) source.
   */
  unique(callbackOrKey?: KeyOrCallback<T>, strict = false): LazyCollection<T> {
    const self = this;

    return this.spawn(function* () {
      const seen = new Set<unknown>();
      let position = 0;

      for (const [key, value] of self.getIterator()) {
        const extracted = callbackOrKey === undefined ? value : Collection.extract(value, callbackOrKey, key);
        const primitive =
          extracted === null ||
          extracted === undefined ||
          (typeof extracted !== 'object' && typeof extracted !== 'function');

        // Same token rules as Collection::unique: strict mode compares
        // identity; loose mode compares primitives by their string form and
        // objects by identity.
        const token = strict || !primitive ? extracted : String(extracted);

        if (!seen.has(token)) {
          seen.add(token);
          yield [keptKey(key, position), value];

          if (typeof key === 'number') {
            position++;
          }
        }
      }
    });
  }

  /**
   * Get the items whose extracted value repeats, excluding each first
   * occurrence
   */
  duplicates(callbackOrKey?: KeyOrCallback<T>, strict = false): LazyCollection<T> {
    const self = this;

    return this.spawn(function* () {
      const seen = new Set<unknown>();
      let position = 0;

      for (const [key, value] of self.getIterator()) {
        const extracted = callbackOrKey === undefined ? value : Collection.extract(value, callbackOrKey, key);
        const primitive =
          extracted === null ||
          extracted === undefined ||
          (typeof extracted !== 'object' && typeof extracted !== 'function');
        const token = strict || !primitive ? extracted : String(extracted);

        if (seen.has(token)) {
          yield [keptKey(key, position), value];

          if (typeof key === 'number') {
            position++;
          }
        } else {
          seen.add(token);
        }
      }
    });
  }

  /**
   * Group the items by the given key or callback result
   *
   * Grouping needs every value, so this materializes through Collection and
   * keeps its group semantics untouched.
   */
  groupBy(callbackOrKey: KeyOrCallback<T>, preserveKeys = false): LazyCollection<Collection<T>> {
    return this.passthru((collection) => collection.groupBy(callbackOrKey, preserveKeys));
  }

  /**
   * Key the stream by the given key or callback result
   */
  keyBy(callbackOrKey: KeyOrCallback<T>): LazyCollection<T> {
    const self = this;

    return this.spawn(function* () {
      for (const [key, value] of self.getIterator()) {
        yield [Collection.normalizeKey(Collection.extract(value, callbackOrKey, key)), value] as LazyEntry<T>;
      }
    });
  }

  /**
   * Pluck a column of values from the stream, optionally keyed by another
   */
  pluck(values: KeyOrCallback<T>, key?: KeyOrCallback<T>): LazyCollection<any> {
    const self = this;

    return this.spawn(function* () {
      let position = 0;

      for (const [entryKey, item] of self.getIterator()) {
        const value = Collection.extract(item, values, entryKey);

        if (key === undefined) {
          yield [position++, value] as LazyEntry<any>;
        } else {
          yield [Collection.normalizeKey(Collection.extract(item, key, entryKey)), value] as LazyEntry<any>;
        }
      }
    });
  }

  /**
   * Filter items where the given key (or truth test) matches a comparison
   *
   * Supports where(key), where(key, value), where(key, operator, value) and
   * where(callback), with Collection's comparison semantics.
   */
  where(callbackOrKey: KeyOrCallback<T>, operator?: any, value?: any): LazyCollection<T> {
    const predicate = this.wherePredicate(callbackOrKey, operator, value);

    return this.filter((item, key) => Boolean(predicate(item, key)));
  }

  /**
   * Filter items where the given key's value is within the given values
   */
  whereIn(
    key: KeyOrCallback<T>,
    values: any[] | Collection<any> | LazyCollection<any>,
    strict = false
  ): LazyCollection<T> {
    const list = values instanceof LazyCollection || values instanceof Collection ? values.all() : values;

    return this.filter((item, itemKey) => {
      const extracted = Collection.extract(item, key, itemKey);

      return list.some((candidate: any) =>
        strict ? candidate === extracted : Collection.looselyEqual(extracted, candidate)
      );
    });
  }

  /**
   * Filter items where the given key's value is not within the given values
   */
  whereNotIn(
    key: KeyOrCallback<T>,
    values: any[] | Collection<any> | LazyCollection<any>,
    strict = false
  ): LazyCollection<T> {
    const list = values instanceof LazyCollection || values instanceof Collection ? values.all() : values;

    return this.filter((item, itemKey) => {
      const extracted = Collection.extract(item, key, itemKey);

      return !list.some((candidate: any) =>
        strict ? candidate === extracted : Collection.looselyEqual(extracted, candidate)
      );
    });
  }

  // ---------------------------------------------------------------------------
  // Sorting (materializing: a total order needs every value)
  // ---------------------------------------------------------------------------

  /**
   * Sort the stream's values
   */
  sort(compare?: (a: T, b: T) => number): LazyCollection<T> {
    return this.passthru((collection) => collection.sort(compare));
  }

  /**
   * Sort the stream by a key or callback result
   */
  sortBy(callbackOrKey: KeyOrCallback<T>, descending = false): LazyCollection<T> {
    return this.passthru((collection) => collection.sortBy(callbackOrKey, descending));
  }

  /**
   * Sort the stream in descending order by a key or callback result
   */
  sortByDesc(callbackOrKey: KeyOrCallback<T>): LazyCollection<T> {
    return this.sortBy(callbackOrKey, true);
  }

  // ---------------------------------------------------------------------------
  // Nesting
  // ---------------------------------------------------------------------------

  /**
   * Collapse a stream of arrays / collections into a single stream
   *
   * Values that are not lists pass straight through, like Collection::collapse.
   */
  collapse(): LazyCollection<any> {
    const self = this;

    return this.spawn(function* () {
      let key = 0;

      for (const [, value] of self.getIterator()) {
        const nested = listValues(value);

        if (nested === null) {
          yield [key++, value];
        } else {
          for (const item of nested) {
            yield [key++, item];
          }
        }
      }
    });
  }

  /**
   * Flatten a multi-dimensional stream up to the given depth
   */
  flatten(depth = Infinity): LazyCollection<any> {
    const self = this;

    const stream = function* (item: any, level: number): Generator<any, void, unknown> {
      const nested = listValues(item);

      if (nested !== null && level < depth) {
        for (const value of nested) {
          yield* stream(value, level + 1);
        }
      } else {
        yield item;
      }
    };

    return this.spawn(function* () {
      let key = 0;

      for (const [, value] of self.getIterator()) {
        for (const item of stream(value, 0)) {
          yield [key++, item] as LazyEntry<any>;
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Retrieving values
  // ---------------------------------------------------------------------------

  /**
   * Get the first item, optionally the first item matching a truth test
   *
   * Pulls at most until the match, so the remainder of the source is never
   * touched; the opened pass is closed either way, running any cleanup.
   */
  first(callback?: (value: T, key: CollectionKey) => unknown, defaultValue?: T): T | undefined {
    for (const [key, value] of this.getIterator()) {
      if (!callback || callback(value, key)) {
        return value;
      }
    }

    return defaultValue;
  }

  /**
   * Get the last item, optionally the last item matching a truth test
   */
  last(callback?: (value: T, key: CollectionKey) => unknown, defaultValue?: T): T | undefined {
    let needle: T | undefined;
    let found = false;

    for (const [key, value] of this.getIterator()) {
      if (!callback || callback(value, key)) {
        needle = value;
        found = true;
      }
    }

    return found ? needle : defaultValue;
  }

  /**
   * Get the first item matching the given where clause
   */
  firstWhere(callbackOrKey: KeyOrCallback<T>, operator?: any, value?: any): T | undefined {
    const predicate = this.wherePredicate(callbackOrKey, operator, value);

    for (const [key, item] of this.getIterator()) {
      if (predicate(item, key)) {
        return item;
      }
    }

    return undefined;
  }

  /**
   * Get the first item, failing when nothing matches
   */
  firstOrFail(key?: KeyOrCallback<T>, operator?: any, value?: any): T {
    const predicate = key === undefined || key === null ? undefined : this.wherePredicate(key, operator, value);

    for (const [entryKey, item] of this.getIterator()) {
      if (!predicate || predicate(item, entryKey)) {
        return item;
      }
    }

    throw new ItemNotFoundException('Item not found.');
  }

  /**
   * Get the single item matching the criteria, failing on none or many
   */
  sole(key?: KeyOrCallback<T>, operator?: any, value?: any): T {
    const predicate = key === undefined || key === null ? undefined : this.wherePredicate(key, operator, value);
    const matches: T[] = [];

    for (const [entryKey, item] of this.getIterator()) {
      if (!predicate || predicate(item, entryKey)) {
        matches.push(item);

        if (matches.length > 1) {
          throw new MultipleItemsFoundException('Multiple items from the collection were found.');
        }
      }
    }

    if (matches.length === 0) {
      throw new ItemNotFoundException('Item not found.');
    }

    return matches[0];
  }

  // ---------------------------------------------------------------------------
  // Reducing and aggregating
  // ---------------------------------------------------------------------------

  /**
   * Reduce the stream to a single value
   *
   * Without an initial value the first pulled item seeds the carry, matching
   * Collection::reduce; empty streams reduce to undefined.
   */
  reduce<U>(callback: (carry: U, value: T, key: CollectionKey) => U, initialValue?: U): U | undefined {
    let carry = initialValue as U;
    let started = initialValue !== undefined;

    for (const [key, value] of this.getIterator()) {
      if (!started) {
        carry = value as unknown as U;
        started = true;
        continue;
      }

      carry = callback(carry, value, key);
    }

    return started ? carry : undefined;
  }

  /**
   * Reduce the stream into several aggregate values spread across the callback
   *
   * The reducer must return an array, like Laravel's reduceSpread.
   */
  reduceSpread<R extends any[]>(callback: (...args: any[]) => R, ...initial: R): R {
    let result: any = [...initial];

    for (const [key, value] of this.getIterator()) {
      result = callback(...result, value, key);

      if (!Array.isArray(result)) {
        throw new TypeError(
          `LazyCollection::reduceSpread expects reducer to return an array, but got a '${typeof result}' instead.`
        );
      }
    }

    return result as R;
  }

  /**
   * Get the sum of the given values or key
   */
  sum(callbackOrKey?: KeyOrCallback<T>): number {
    let total = 0;

    for (const [key, value] of this.getIterator()) {
      const numeric = Number(callbackOrKey === undefined ? value : Collection.extract(value, callbackOrKey, key));

      if (!Number.isNaN(numeric)) {
        total += numeric;
      }
    }

    return total;
  }

  /**
   * Get the average value of a given key or of the stream values
   */
  avg(callbackOrKey?: KeyOrCallback<T>): number {
    let total = 0;
    let count = 0;

    for (const [key, value] of this.getIterator()) {
      const numeric = Number(callbackOrKey === undefined ? value : Collection.extract(value, callbackOrKey, key));

      if (!Number.isNaN(numeric)) {
        total += numeric;
      }

      count++;
    }

    return count === 0 ? 0 : total / count;
  }

  /**
   * Get the minimum value of the stream or of a given key
   */
  min(callbackOrKey?: KeyOrCallback<T>): any {
    return this.extremum(callbackOrKey, -1);
  }

  /**
   * Get the maximum value of the stream or of a given key
   */
  max(callbackOrKey?: KeyOrCallback<T>): any {
    return this.extremum(callbackOrKey, 1);
  }

  /**
   * Extremum helper for min/max: direction -1 for min, 1 for max
   */
  protected extremum(callbackOrKey: KeyOrCallback<T> | undefined, direction: -1 | 1): any {
    let best: any;
    let found = false;

    for (const [key, value] of this.getIterator()) {
      const extracted = callbackOrKey === undefined ? value : Collection.extract(value, callbackOrKey, key);

      if (extracted === null || extracted === undefined) {
        continue;
      }

      if (!found) {
        best = extracted;
        found = true;
        continue;
      }

      if (direction === -1 ? extracted < best : extracted > best) {
        best = extracted;
      }
    }

    return found ? best : undefined;
  }

  /**
   * Count how often each key or callback result occurs
   *
   * The counts only complete once the stream ends, so the pairs arrive as the
   * final flush of an otherwise lazy pass.
   */
  countBy(callbackOrKey?: KeyOrCallback<T>): LazyCollection<number> {
    const self = this;

    return this.spawn(function* () {
      const order: CollectionKey[] = [];
      const counts = new Map<string, number>();

      for (const [key, value] of self.getIterator()) {
        const group = callbackOrKey === undefined ? value : Collection.extract(value, callbackOrKey, key);
        const bucketKey = String(group);
        const existing = counts.get(bucketKey);

        if (existing === undefined) {
          order.push(Collection.normalizeKey(bucketKey));
          counts.set(bucketKey, 1);
        } else {
          counts.set(bucketKey, existing + 1);
        }
      }

      for (const groupKey of order) {
        yield [groupKey, counts.get(String(groupKey)) as number] as LazyEntry<number>;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Truth tests
  // ---------------------------------------------------------------------------

  /**
   * Determine if the stream contains the given value, values, or matching
   * truth test
   */
  contains(searchTerm: any): boolean {
    if (typeof searchTerm === 'function') {
      return this.first(searchTerm) !== undefined;
    }

    if (Array.isArray(searchTerm)) {
      return searchTerm.every((term) => this.contains(term));
    }

    for (const value of this) {
      if (Collection.looselyEqual(value, searchTerm)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Alias for contains
   */
  some(searchTerm: any): boolean {
    return this.contains(searchTerm);
  }

  /**
   * Determine if all items pass the given truth test, key or comparison
   */
  every(key: KeyOrCallback<T>, operator?: any, value?: any): boolean {
    const callback =
      operator === undefined && value === undefined
        ? typeof key === 'function'
          ? (key as (value: T, key: CollectionKey) => unknown)
          : (item: T, itemKey: CollectionKey) => Boolean(Collection.extract(item, key, itemKey))
        : this.wherePredicate(key, operator, value);

    for (const [entryKey, item] of this.getIterator()) {
      if (!callback(item, entryKey)) {
        return false;
      }
    }

    return true;
  }

  /**
   * Determine if the stream has no items
   *
   * Only the first value is pulled - and then the pass is closed, running any
   * source cleanup.
   */
  isEmpty(): boolean {
    const iterator = this[Symbol.iterator]();
    const first = iterator.next();

    if (first.done === true) {
      return true;
    }

    iterator.return?.();

    return false;
  }

  /**
   * Determine if the stream has at least one item
   */
  isNotEmpty(): boolean {
    return !this.isEmpty();
  }

  /**
   * Count the number of items in the stream
   */
  count(): number {
    let total = 0;

    for (const value of this) {
      total++;
    }

    return total;
  }

  // ---------------------------------------------------------------------------
  // Conversion
  // ---------------------------------------------------------------------------

  /**
   * Collect the (keyed) stream into an eager Collection
   */
  collect(): Collection<T> {
    const result = new Collection<T>([]);

    for (const [key, value] of this.getIterator()) {
      result.put(key, value);
    }

    return result;
  }

  /**
   * Get all values in the stream as a plain array
   *
   * Drains the generator, so on a one-shot source this consumes it.
   */
  all(): T[] {
    const values: T[] = [];

    for (const value of this) {
      values.push(value);
    }

    return values;
  }

  /**
   * Convert the stream to its array representation, recursively serializing
   * nested collections
   */
  toArray(): any[] {
    return this.all().map((item) =>
      item instanceof Collection || item instanceof LazyCollection ? item.toArray() : item
    );
  }

  /**
   * Get the stream as JSON serializable data
   */
  jsonSerialize(): any[] {
    return this.toArray();
  }

  /**
   * Hook used by JSON.stringify
   */
  toJSON(): any[] {
    return this.jsonSerialize();
  }

  // ---------------------------------------------------------------------------
  // Async helpers
  // ---------------------------------------------------------------------------

  /**
   * Drain the async stream into a plain array
   */
  async allAsync(): Promise<T[]> {
    const values: T[] = [];

    for await (const value of this) {
      values.push(value);
    }

    return values;
  }

  /**
   * Drain the async stream into an eager Collection
   */
  async collectAsync(): Promise<Collection<T>> {
    const result = new Collection<T>([]);

    for await (const [key, value] of this.getAsyncIterator()) {
      result.put(key, value);
    }

    return result;
  }

  /**
   * Await a callback over each item; returning false stops the stream
   */
  async eachAsync(callback: (value: T, key: CollectionKey) => unknown): Promise<this> {
    for await (const [key, value] of this.getAsyncIterator()) {
      if ((await callback(value, key)) === false) {
        break;
      }
    }

    return this;
  }

  /**
   * Take the first n items from an async stream
   */
  takeAsync(limit: number): LazyCollection<T> {
    const self = this;

    return this.spawnAsync(async function* () {
      let remaining = limit;

      if (remaining <= 0) {
        return;
      }

      for await (const entry of self.getAsyncIterator()) {
        yield entry;
        remaining--;

        if (remaining === 0) {
          break;
        }
      }
    });
  }

  /**
   * Map an async stream lazily
   */
  mapAsync<U>(callback: (value: T, key: CollectionKey) => U | Promise<U>): LazyCollection<U> {
    const self = this;

    return this.spawnAsync(async function* () {
      for await (const [key, value] of self.getAsyncIterator()) {
        yield [key, await callback(value, key)] as LazyEntry<U>;
      }
    });
  }

  /**
   * Filter an async stream lazily
   */
  filterAsync(predicate: (value: T, key: CollectionKey) => unknown | Promise<unknown>): LazyCollection<T> {
    const self = this;

    return this.spawnAsync(async function* () {
      for await (const [key, value] of self.getAsyncIterator()) {
        if (await predicate(value, key)) {
          yield [key, value];
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * An empty stream of this collection's type
   */
  protected spawnEmpty(): LazyCollection<T> {
    const Ctor = this.constructor as unknown as new (source?: LazySource<T>, cleanup?: () => void) => LazyCollection<T>;

    return new Ctor(null);
  }

  /**
   * Pass this lazy collection through a method on the eager collection class
   *
   * Used by the operators that need every value (sorting, keyed merging,
   * grouping): the semantics stay exactly Collection's, only the entry and
   * exit points are lazy streams.
   */
  protected passthru<R>(callback: (collection: Collection<T>) => Collection<R> | readonly R[]): LazyCollection<R> {
    const self = this;

    return this.spawn(function* () {
      const result = callback(self.collect());

      if (result instanceof Collection) {
        const keys = result.keys().all() as CollectionKey[];
        const values = result.all();

        for (let index = 0; index < values.length; index++) {
          yield [keys[index], values[index]] as LazyEntry<R>;
        }
      } else {
        let index = 0;

        for (const value of result) {
          yield [index++, value] as LazyEntry<R>;
        }
      }
    });
  }
}
