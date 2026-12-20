/**
 * Log Context Repository - unit coverage
 *
 * Every bag operation (normal and hidden), scope restoration across the three
 * exit paths, async concurrency isolation, and the dehydrate/hydrate round
 * trip with its events and failure hooks. The repository is exercised directly
 * here; the provider, logger, HTTP, and queue integrations live in
 * ContextServiceProvider.test.ts.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { Container } from '@/Container/Container';
import { Dispatcher } from '@/Events/Dispatcher';
import { Repository } from '@/Log/Context/Repository';

function makeRepository(): Repository {
  return new Repository(new Dispatcher(new Container()));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Values JSON can round-trip without surprise */
const safeValue: Record<string, any> = {
  string: 'abc',
  number: 42.5,
  integer: 7,
  boolean: true,
  nullish: null,
  nested: { list: [1, 'two', { three: 3 }] },
};

afterEach(() => {
  // The hydration rescue hook is process-static (Laravel parity); never let a
  // test leak its handler into the next one.
  makeRepository().handleUnserializeExceptionsUsing(null);
});

describe('normal bag operations', () => {
  it('reports presence with has/missing', () => {
    const ctx = makeRepository();

    expect(ctx.has('request_id')).toBe(false);
    expect(ctx.missing('request_id')).toBe(true);

    ctx.add('request_id', 'abc');

    expect(ctx.has('request_id')).toBe(true);
    expect(ctx.missing('request_id')).toBe(false);
  });

  it('treats a stored null as present but falling through to the default', () => {
    const ctx = makeRepository();
    ctx.add('user_id', null);

    expect(ctx.has('user_id')).toBe(true);
    expect(ctx.get('user_id', 'fallback')).toBe('fallback');
    expect(ctx.all()).toEqual({ user_id: null });
  });

  it('adds single pairs and whole objects, chaining for both', () => {
    const ctx = makeRepository();

    const returned = ctx.add('a', 1).add({ b: 2, c: 3 });

    expect(returned).toBe(ctx);
    expect(ctx.all()).toEqual({ a: 1, b: 2, c: 3 });
  });

  it('returns copies from all() so callers cannot mutate the live bag', () => {
    const ctx = makeRepository();
    ctx.add('a', 1);

    const snapshot = ctx.all();
    snapshot.a = 999;
    snapshot.extra = true;

    expect(ctx.all()).toEqual({ a: 1 });
  });

  it('gets values with plain and closure defaults', () => {
    const ctx = makeRepository();
    ctx.add('present', 'here');

    expect(ctx.get('present')).toBe('here');
    expect(ctx.get('absent')).toBeUndefined();
    expect(ctx.get('absent', 'fallback')).toBe('fallback');
    expect(ctx.get('absent', () => 'computed')).toBe('computed');
  });

  it('pulls a value and forgets it', () => {
    const ctx = makeRepository();
    ctx.add('token', 'secret-ish');

    expect(ctx.pull('token')).toBe('secret-ish');
    expect(ctx.has('token')).toBe(false);
    expect(ctx.pull('token', 'gone')).toBe('gone');
  });

  it('selects keys with only() and drops them with except()', () => {
    const ctx = makeRepository();
    ctx.add({ a: 1, b: 2, c: 3 });

    expect(ctx.only('a')).toEqual({ a: 1 });
    expect(ctx.only(['a', 'c'])).toEqual({ a: 1, c: 3 });
    expect(ctx.only(['a', 'missing'])).toEqual({ a: 1 });
    expect(ctx.except(['a'])).toEqual({ b: 2, c: 3 });
    expect(ctx.except('c')).toEqual({ a: 1, b: 2 });
  });

  it('adds only when missing with addIf()', () => {
    const ctx = makeRepository();
    ctx.add('theme', 'dark');

    ctx.addIf('theme', 'light').addIf('language', 'en');

    expect(ctx.all()).toEqual({ theme: 'dark', language: 'en' });
  });

  it('remembers lazily and returns the stored value', () => {
    const ctx = makeRepository();
    let computed = 0;

    const first = ctx.remember('key', () => {
      computed++;
      return 'lazy';
    });
    const second = ctx.remember('key', () => {
      computed++;
      return 'other';
    });

    expect(first).toBe('lazy');
    expect(second).toBe('lazy');
    expect(computed).toBe(1);
    expect(ctx.get('key')).toBe('lazy');
  });

  it('forgets single keys and lists', () => {
    const ctx = makeRepository();
    ctx.add({ a: 1, b: 2, c: 3 });

    ctx.forget('a').forget(['b', 'c']);

    expect(ctx.isEmpty()).toBe(true);
  });

  it('pushes, pops, and inspects stacks', () => {
    const ctx = makeRepository();

    ctx.push('path', '/home');
    ctx.push('path', '/projects', '/orchestr');

    expect(ctx.get('path')).toEqual(['/home', '/projects', '/orchestr']);
    expect(ctx.pop('path')).toBe('/orchestr');
    expect(ctx.get('path')).toEqual(['/home', '/projects']);
    expect(ctx.pop('path')).toBe('/projects');
  });

  it('refuses to push onto non-list values and to pop empty stacks', () => {
    const ctx = makeRepository();
    ctx.add('scalar', 'not a stack');

    expect(() => ctx.push('scalar', 'x')).toThrow('Unable to push value onto context stack for key [scalar].');
    expect(() => ctx.pop('scalar')).toThrow('Unable to pop value from context stack for key [scalar].');
    expect(() => ctx.pop('never-set')).toThrow('Unable to pop value from context stack for key [never-set].');

    ctx.push('empty');
    expect(() => ctx.pop('empty')).toThrow('Unable to pop value from context stack for key [empty].');
  });

  it('answers stackContains with loose, strict, and predicate modes', () => {
    const ctx = makeRepository();
    ctx.push('codes', 5, 'six');

    expect(ctx.stackContains('codes', '5')).toBe(true);
    expect(ctx.stackContains('codes', '5', true)).toBe(false);
    expect(ctx.stackContains('codes', 'six')).toBe(true);
    expect(ctx.stackContains('codes', (value: unknown) => value === 5)).toBe(true);
    expect(ctx.stackContains('codes', (value: unknown) => typeof value === 'string')).toBe(true);
    expect(ctx.stackContains('codes', (value: unknown) => value === 99)).toBe(false);
    expect(() => ctx.stackContains('missing-stack', 'anything')).not.toThrow();
    expect(ctx.stackContains('missing-stack', 'anything')).toBe(false);
    expect(() => ctx.stackContains('codes', 5)).not.toThrow();

    ctx.add('scalar', 1);
    expect(() => ctx.stackContains('scalar', 1)).toThrow('Given key [scalar] is not a stack.');
  });

  it('increments and decrements counters', () => {
    const ctx = makeRepository();

    ctx.increment('queries');
    ctx.increment('queries', 2);
    ctx.decrement('queries');
    ctx.decrement('rows', 5);

    expect(ctx.get('queries')).toBe(2);
    expect(ctx.get('rows')).toBe(-5);

    ctx.add('numeric_string', '5');
    ctx.increment('numeric_string');
    expect(ctx.get('numeric_string')).toBe(6);
  });
});

describe('hidden bag operations', () => {
  it('keeps hidden values out of the normal bag and reports presence', () => {
    const ctx = makeRepository();
    ctx.add('public', 'yes');
    ctx.addHidden('api_key', 'sk_live_123');

    expect(ctx.all()).toEqual({ public: 'yes' });
    expect(ctx.allHidden()).toEqual({ api_key: 'sk_live_123' });
    expect(JSON.stringify(ctx.all())).not.toContain('sk_live_123');

    expect(ctx.hasHidden('api_key')).toBe(true);
    expect(ctx.missingHidden('api_key')).toBe(false);
    expect(ctx.hasHidden('public')).toBe(false);
    expect(ctx.has('api_key')).toBe(false);
  });

  it('mirrors get/pull/only/except/addIf/remember/forget on the hidden bag', () => {
    const ctx = makeRepository();

    expect(ctx.getHidden('absent', 'fallback')).toBe('fallback');
    expect(ctx.getHidden('absent', () => 'computed')).toBe('computed');

    ctx.addHidden({ a: 1, b: 2 });
    ctx.addHiddenIf('a', 99);
    ctx.rememberHidden('a', 111);
    const created = ctx.rememberHidden('c', () => 3);

    expect(ctx.getHidden('a')).toBe(1);
    expect(created).toBe(3);
    expect(ctx.onlyHidden(['a', 'b', 'zz'])).toEqual({ a: 1, b: 2 });
    expect(ctx.exceptHidden(['a'])).toEqual({ b: 2, c: 3 });

    expect(ctx.pullHidden('b')).toBe(2);
    expect(ctx.hasHidden('b')).toBe(false);

    ctx.forgetHidden(['a', 'c']);
    expect(ctx.allHidden()).toEqual({});
  });

  it('mirrors stack operations on hidden stacks', () => {
    const ctx = makeRepository();

    ctx.pushHidden('route', 'home');
    ctx.pushHidden('route', 'show', 'edit');
    expect(ctx.popHidden('route')).toBe('edit');
    expect(ctx.getHidden('route')).toEqual(['home', 'show']);
    expect(ctx.hiddenStackContains('route', 'home')).toBe(true);
    expect(ctx.hiddenStackContains('route', 'home', true)).toBe(true);
    expect(ctx.hiddenStackContains('route', (value: unknown) => value === 'show')).toBe(true);

    ctx.addHidden('scalar', 1);
    expect(() => ctx.pushHidden('scalar', 'x')).toThrow(
      'Unable to push value onto hidden context stack for key [scalar].'
    );
    expect(() => ctx.popHidden('scalar')).toThrow('Unable to pop value from hidden context stack for key [scalar].');
    expect(() => ctx.hiddenStackContains('scalar', 1)).toThrow('Given key [scalar] is not a stack.');
  });

  it('mirrors counters on the hidden bag', () => {
    const ctx = makeRepository();

    ctx.incrementHidden('retries');
    ctx.incrementHidden('retries', 2);
    ctx.decrementHidden('budget', 10);

    expect(ctx.getHidden('retries')).toBe(3);
    expect(ctx.getHidden('budget')).toBe(-10);
    expect(ctx.all()).toEqual({});
  });

  it('counts hidden values when deciding emptiness', () => {
    const ctx = makeRepository();

    ctx.addHidden('secret', 1);
    expect(ctx.isEmpty()).toBe(false);

    ctx.flush();
    expect(ctx.isEmpty()).toBe(true);
  });
});

describe('scope()', () => {
  it('merges data and hidden for the callback and restores after return', () => {
    const ctx = makeRepository();
    ctx.add('outer', 'kept');

    const result = ctx.scope(
      () => {
        ctx.add('inner', 'temporary');
        ctx.addHidden('inner_secret', 'temporary');
        expect(ctx.get('outer')).toBe('kept');
        expect(ctx.get('inner')).toBe('temporary');
        return 'value';
      },
      { step: 'checkout' }
    );

    expect(result).toBe('value');
    expect(ctx.get('step')).toBeUndefined();
    expect(ctx.all()).toEqual({ outer: 'kept' });
    expect(ctx.allHidden()).toEqual({});
  });

  it('lets scope data override inherited keys only inside the scope', () => {
    const ctx = makeRepository();
    ctx.add('user_id', 1);

    ctx.scope(
      () => {
        expect(ctx.get('user_id')).toBe(2);
        ctx.add('user_id', 3);
        expect(ctx.get('user_id')).toBe(3);
      },
      { user_id: 2 }
    );

    expect(ctx.get('user_id')).toBe(1);
  });

  it('restores state when the callback throws', () => {
    const ctx = makeRepository();
    ctx.add('before', 'this');

    expect(() =>
      ctx.scope(
        () => {
          ctx.add('during', 'that');
          throw new Error('boom');
        },
        { tagged: true }
      )
    ).toThrow('boom');

    expect(ctx.all()).toEqual({ before: 'this' });
  });

  it('restores state when the callback returns a rejected promise', async () => {
    const ctx = makeRepository();
    ctx.add('before', 'this');

    await expect(
      ctx.scope(async () => {
        ctx.add('during', 'that');
        await sleep(1);
        throw new Error('async boom');
      })
    ).rejects.toThrow('async boom');

    expect(ctx.all()).toEqual({ before: 'this' });
  });

  it('nests: inner scopes see outer values, then vanish', () => {
    const ctx = makeRepository();
    ctx.add('level', 'root');

    ctx.scope(
      () => {
        expect(ctx.get('level')).toBe('outer');
        ctx.add('outer_only', true);

        ctx.scope(
          () => {
            expect(ctx.get('outer_only')).toBe(true);
            ctx.add('inner_only', true);
          },
          { level: 'inner' }
        );

        expect(ctx.missing('inner_only')).toBe(true);
        expect(ctx.get('level')).toBe('outer');
      },
      { level: 'outer' }
    );

    expect(ctx.all()).toEqual({ level: 'root' });
  });

  it('keeps parallel async scopes isolated from each other', async () => {
    const ctx = makeRepository();
    const observed: Array<Record<string, any>> = [];

    await Promise.all([
      ctx.scope(async () => {
        ctx.add('request_id', 'one');
        ctx.increment('count');
        await sleep(5);
        observed.push({ id: ctx.get('request_id'), count: ctx.get('count') });
      }),
      ctx.scope(async () => {
        ctx.add('request_id', 'two');
        ctx.increment('count');
        ctx.increment('count');
        await sleep(1);
        observed.push({ id: ctx.get('request_id'), count: ctx.get('count') });
      }),
      ctx.scope(async () => {
        ctx.add('request_id', 'three');
        await sleep(3);
        observed.push({ id: ctx.get('request_id'), count: ctx.get('count') });
      }),
    ]);

    expect(observed).toHaveLength(3);
    expect(observed).toContainEqual({ id: 'one', count: 1 });
    expect(observed).toContainEqual({ id: 'two', count: 2 });
    expect(observed).toContainEqual({ id: 'three', count: undefined });
    expect(ctx.isEmpty()).toBe(true);
  });

  it('isolates hidden values across concurrent scopes as well', async () => {
    const ctx = makeRepository();

    const seen = await Promise.all([
      ctx.scope(async () => {
        ctx.addHidden('token', 'alpha');
        await sleep(3);
        return ctx.getHidden('token');
      }),
      ctx.scope(async () => {
        ctx.addHidden('token', 'beta');
        await sleep(1);
        return ctx.getHidden('token');
      }),
    ]);

    expect(seen).toEqual(['alpha', 'beta']);
    expect(ctx.allHidden()).toEqual({});
  });

  it('scopes stay bound across later awaits while the outer scope continues', async () => {
    const ctx = makeRepository();
    let innerSeen: unknown = 'never';

    await ctx.scope(async () => {
      ctx.add('phase', 'inside');

      const detached = (async () => {
        await sleep(10);
        innerSeen = ctx.get('phase');
      })();

      await sleep(1);
      expect(ctx.get('phase')).toBe('inside');
      await detached;
    });

    expect(innerSeen).toBe('inside');
    expect(ctx.missing('phase')).toBe(true);
  });
});

describe('flush and isEmpty', () => {
  it('flush clears both bags and keeps the repository usable', () => {
    const ctx = makeRepository();
    ctx.add('a', 1).addHidden('b', 2);

    ctx.flush();

    expect(ctx.all()).toEqual({});
    expect(ctx.allHidden()).toEqual({});
    expect(ctx.isEmpty()).toBe(true);

    ctx.add('c', 3);
    expect(ctx.isEmpty()).toBe(false);
  });

  it('flush inside a scope only clears that scope', () => {
    const ctx = makeRepository();
    ctx.add('ambient', 'kept');

    ctx.scope(() => {
      ctx.flush();
      expect(ctx.isEmpty()).toBe(true);
    });

    expect(ctx.all()).toEqual({ ambient: 'kept' });
  });
});

describe('dehydrate()', () => {
  it('returns null while the context is empty', async () => {
    const ctx = makeRepository();

    expect(await ctx.dehydrate()).toBeNull();
  });

  it('serializes JSON-safe values per key from both bags', async () => {
    const ctx = makeRepository();
    ctx.add(safeValue);
    ctx.addHidden('api_key', 'sk_live_123');

    const snapshot = await ctx.dehydrate();

    expect(snapshot).not.toBeNull();
    expect(Object.keys(snapshot!.data).sort()).toEqual(Object.keys(safeValue).sort());
    expect(snapshot!.data.string).toBe('"abc"');
    expect(JSON.parse(snapshot!.data.nested)).toEqual(safeValue.nested);
    expect(snapshot!.hidden.api_key).toBe('"sk_live_123"');
  });

  it('normalizes undefined values to null across the round trip', async () => {
    const ctx = makeRepository();
    ctx.add('unset_pair', undefined);

    const restored = makeRepository().hydrate(await ctx.dehydrate());

    expect((await restored).all()).toEqual({ unset_pair: null });
  });

  it('rejects closures instead of putting them in the payload', async () => {
    const ctx = makeRepository();
    ctx.add('callback', () => 'never');

    await expect(ctx.dehydrate()).rejects.toThrow(/key \[callback\] cannot be serialized/);
  });

  it('rejects circular structures without echoing hidden values into errors', async () => {
    const ctx = makeRepository();
    const circular: Record<string, any> = { label: 'loop' };
    circular.self = circular;
    ctx.addHidden('loop', circular);

    await expect(ctx.dehydrate()).rejects.toThrow(/hidden key \[loop\] cannot be serialized/);

    // Neither the message nor any cause may carry the value's contents
    try {
      await ctx.dehydrate();
      expect.unreachable();
    } catch (error) {
      expect((error as Error).cause).toBeUndefined();
      expect((error as Error).message).not.toContain('circular');
      expect((error as Error).message).not.toContain('loop"');
    }
  });

  it('runs dehydrating listeners against an outbound copy only', async () => {
    const ctx = makeRepository();
    let received: unknown;

    ctx.dehydrating((outbound) => {
      received = outbound;
      outbound.add('added_by_listener', true);
      outbound.forget('drop_me');
    });
    ctx.add('drop_me', 'gone');

    const snapshot = await ctx.dehydrate();

    expect(received).not.toBe(ctx);
    expect(JSON.parse(snapshot!.data.added_by_listener)).toBe(true);
    expect(snapshot!.data.drop_me).toBeUndefined();
    // The live context is untouched by what the listener did to the copy
    expect(ctx.all()).toEqual({ drop_me: 'gone' });
    expect(ctx.missing('added_by_listener')).toBe(true);
  });

  it('snapshots the values of the current async scope, not another scope', async () => {
    const ctx = makeRepository();
    ctx.add('request_id', 'ambient');

    const snapshot = await ctx.scope(() => {
      ctx.add('request_id', 'scoped');
      return ctx.dehydrate();
    });

    expect(JSON.parse(snapshot!.data.request_id)).toBe('scoped');
    expect(ctx.get('request_id')).toBe('ambient');
  });
});

describe('hydrate()', () => {
  it('round-trips every value into the matching bag', async () => {
    const source = makeRepository();
    source.add(safeValue);
    source.addHidden('api_key', 'sk_live_123');

    const target = makeRepository();
    target.add('stale', 'flushed away');
    target.addHidden('stale_secret', 'flushed away');

    const returned = await target.hydrate(await source.dehydrate());

    expect(returned).toBe(target);
    expect(target.all()).toEqual(safeValue);
    expect(target.allHidden()).toEqual({ api_key: 'sk_live_123' });
  });

  it('clears the current scope even when hydrating null, so jobs do not inherit', async () => {
    const ctx = makeRepository();

    await ctx.scope(
      async () => {
        await ctx.hydrate(null);
        expect(ctx.all()).toEqual({});
        expect(ctx.allHidden()).toEqual({});
      },
      { leaked: true },
      { leaked_secret: true }
    );

    expect(ctx.all()).toEqual({});
  });

  it('hydrates into the scope that is active, never the ambient bag', async () => {
    const ctx = makeRepository();
    ctx.add('ambient', 1);
    const snapshot = await makeRepository().add({ incoming: 'yes' }).dehydrate();

    await ctx.scope(() => ctx.hydrate(snapshot));

    expect(ctx.get('incoming')).toBeUndefined();
    expect(ctx.get('ambient')).toBe(1);
  });

  it('runs hydrated listeners with the repository after values are restored', async () => {
    const ctx = makeRepository();
    const seen: unknown[] = [];

    ctx.hydrated((repository) => {
      seen.push(repository.all());
      repository.addIf('had_incoming', repository.has('incoming'));
    });

    await ctx.hydrate({ data: { incoming: '"yes"' }, hidden: {} });

    expect(seen).toEqual([{ incoming: 'yes' }]);
    expect(ctx.get('had_incoming')).toBe(true);
  });

  it('throws a key-only error for corrupt values and never exposes hidden raw text', async () => {
    const ctx = makeRepository();

    await expect(ctx.hydrate({ data: { broken: 123 as any }, hidden: {} })).rejects.toThrow(
      'Unable to hydrate context value for key [broken].'
    );

    const secretSnapshot = { data: {}, hidden: { token: { not: 'a string' } as any } };
    await expect(ctx.hydrate(secretSnapshot)).rejects.toThrow(
      'Unable to hydrate hidden context value for key [token].'
    );

    try {
      await ctx.hydrate({ data: { broken: 'not-json[' }, hidden: {} });
      expect.unreachable();
    } catch (error) {
      // The parse failure stays inspectable for ordinary keys...
      expect((error as Error).cause).toBeDefined();
    }

    try {
      await ctx.hydrate(secretSnapshot);
      expect.unreachable();
    } catch (error) {
      // ...while hidden failures carry no cause that could leak the secret
      expect((error as Error).cause).toBeUndefined();
      expect((error as Error).message).not.toContain('a string');
    }
  });

  it('routes hydration failures through the rescue hook', async () => {
    const ctx = makeRepository();
    const failures: Array<[string, unknown, boolean]> = [];

    ctx.handleUnserializeExceptionsUsing((error, key, value, hidden) => {
      failures.push([key, value, hidden]);
      return 'rescued';
    });

    await ctx.hydrate({
      data: { broken: 456 as any },
      hidden: { secret_raw: { oops: true } as any },
    });

    expect(failures).toEqual([
      ['broken', 456, false],
      ['secret_raw', { oops: true }, true],
    ]);
    expect(ctx.get('broken')).toBe('rescued');
    expect(ctx.getHidden('secret_raw')).toBe('rescued');
  });

  it('accepts null and missing sections', async () => {
    const ctx = makeRepository();
    ctx.add('gone', true);

    await ctx.hydrate(null);
    expect(ctx.all()).toEqual({});

    ctx.add('also_gone', true);
    await ctx.hydrate({});
    expect(ctx.isEmpty()).toBe(true);
  });
});

describe('async scoping is instance independent', () => {
  it('shares the active scope across repository instances', async () => {
    const first = makeRepository();
    const second = makeRepository();

    await first.scope(async () => {
      first.add('request_id', 'shared');
      expect(second.get('request_id')).toBe('shared');
    });

    expect(second.isEmpty()).toBe(true);
    expect(first.isEmpty()).toBe(true);
  });

  it('keeps ambient fallback state per instance', () => {
    const first = makeRepository();
    const second = makeRepository();

    first.add('ambient', 1);

    expect(second.all()).toEqual({});
  });
});
