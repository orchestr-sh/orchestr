/**
 * Isolated driver semantics: real overlap, explicit serialization rejections,
 * error propagation with task keys, and per-task timeouts that clean up their
 * execution resources without leaking siblings.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConcurrencyManager } from '@/Concurrency/ConcurrencyManager';
import { TaskFailedException } from '@/Concurrency/Exceptions/TaskFailedException';
import { TaskSerializationException } from '@/Concurrency/Exceptions/TaskSerializationException';
import { TaskTimedOutException } from '@/Concurrency/Exceptions/TaskTimedOutException';
import { concurrencyApp, fixturesDir, sleep } from './support';

describe.each(['worker', 'process'] as const)('%s driver isolation', (driver) => {
  let manager: ConcurrencyManager;

  beforeEach(async () => {
    manager = (await concurrencyApp({ default: driver })).make<ConcurrencyManager>('concurrency');
  });

  afterEach(async () => {
    await manager.dispose();
  });

  it('executes independent tasks concurrently (real overlap)', async () => {
    const started = performance.now();

    const results = await manager.run([
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return 0;
      },
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return 1;
      },
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return 2;
      },
    ]);

    const elapsed = performance.now() - started;

    expect(results).toEqual([0, 1, 2]);
    // Sequential execution would need at least 3 * 300ms; overlapped
    // execution finishes near a single sleep plus spawn overhead.
    expect(elapsed).toBeLessThan(660);
  }, 15000);

  it('rejects a captured closure before spawning anything', async () => {
    const threshold = 5;

    const promise = manager.run([() => threshold * 2]);

    await expect(promise).rejects.toBeInstanceOf(TaskSerializationException);

    try {
      await promise;
    } catch (error) {
      const serialization = error as TaskSerializationException;
      expect(serialization.problem).toBe('captured-scope');
      expect(serialization.capturedVariables).toContain('threshold');
      expect(serialization.taskKey).toBe(0);
    }

    expect(manager.activeCount()).toBe(0);
  });

  it('rejects non-transferable results naming the task', async () => {
    await expect(manager.run({ live: () => () => 'function value' })).rejects.toMatchObject({
      name: 'TaskSerializationException',
      problem: 'unserializable-result',
      taskKey: 'live',
    });

    expect(manager.activeCount()).toBe(0);
  });

  it('rejects non-cloneable module task arguments at submission', async () => {
    await expect(
      manager.run([{ module: `${fixturesDir}/tasks.mjs`, export: 'add', arguments: [{ a: () => 1, b: 2 }] }])
    ).rejects.toMatchObject({
      name: 'TaskSerializationException',
      problem: 'unserializable-input',
    });

    expect(manager.activeCount()).toBe(0);
  });

  it('propagates task errors with the original key and stack context', async () => {
    const failure = await manager
      .run({ report: () => JSON.parse('not json at all') })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TaskFailedException);
    const taskFailure = failure as TaskFailedException;

    expect(taskFailure.taskKey).toBe('report');
    expect(taskFailure.message).toContain('[report]');
    expect(taskFailure.stack ?? '').toContain('--- task [report] stack ---');
    // The remote error keeps its original class name
    expect(taskFailure.stack ?? '').toMatch(/SyntaxError|JSON/);

    expect(manager.activeCount()).toBe(0);
  }, 15000);

  it('terminates the slow task on timeout without hanging siblings cleanup', async () => {
    const started = performance.now();

    const failure = await manager
      .run(
        {
          quick: () => 'done',
          slow: async () => {
            await new Promise((resolve) => setTimeout(resolve, 10000));
            return 'never';
          },
        },
        0.25
      )
      .then(() => null)
      .catch((error: unknown) => error);

    const elapsed = performance.now() - started;

    expect(failure).toBeInstanceOf(TaskTimedOutException);
    expect((failure as TaskTimedOutException).taskKey).toBe('slow');
    // The quick sibling completed (or was cleaned) and everything unwound
    // promptly: far below the slow task's own 10s budget.
    expect(elapsed).toBeLessThan(5000);
    expect(manager.activeCount()).toBe(0);
  }, 15000);

  it('kills workers cleanly on failure so a follow-up run still works', async () => {
    await expect(
      manager.run([
        () => {
          throw new Error('inside task');
        },
        () => 'fine',
      ])
    ).rejects.toThrow(/inside task/);

    expect(manager.activeCount()).toBe(0);

    expect(await manager.run(() => 'second run')).toEqual(['second run']);
  }, 15000);

  it('survives task code that writes to stdout/stderr', async () => {
    const results = await manager.run([
      () => {
        console.log('noise from the task');
        console.error('even noisier');
        return 'parsed anyway';
      },
    ]);

    expect(results).toEqual(['parsed anyway']);
  }, 15000);
});

describe('process driver structured value transfer', () => {
  let manager: ConcurrencyManager;

  beforeEach(async () => {
    manager = (await concurrencyApp({ default: 'process' })).make<ConcurrencyManager>('concurrency');
  });

  afterEach(async () => {
    await manager.dispose();
  });

  it('round-trips structured-clone-safe values through the JSON envelope', async () => {
    const [value] = (await manager.run([
      () => ({
        when: new Date(1700000000000),
        tags: new Set(['a', 'b']),
        map: new Map<string, bigint>([['k', 10n]]),
        big: 42n,
        missing: undefined,
        notANumber: NaN,
        pattern: /ab+c/gi,
        bytes: new Uint8Array([1, 2, 3]),
        nested: { list: [1, 'two', null, true] },
      }),
    ])) as [Record<string, any>];

    expect(value.when).toBeInstanceOf(Date);
    expect(value.when.getTime()).toBe(1700000000000);
    expect(value.tags).toBeInstanceOf(Set);
    expect([...value.tags]).toEqual(['a', 'b']);
    expect(value.map).toBeInstanceOf(Map);
    expect(value.map.get('k')).toBe(10n);
    expect(value.big).toBe(42n);
    expect('missing' in value).toBe(true);
    expect(value.missing).toBeUndefined();
    expect(value.notANumber).toBeNaN();
    expect(value.pattern).toBeInstanceOf(RegExp);
    expect(String(value.pattern)).toBe('/ab+c/gi');
    expect(value.bytes).toBeInstanceOf(Uint8Array);
    expect([...value.bytes]).toEqual([1, 2, 3]);
    expect(value.nested.list).toEqual([1, 'two', null, true]);
  }, 15000);
});

describe('sync driver parity', () => {
  let manager: ConcurrencyManager;

  beforeEach(async () => {
    manager = (await concurrencyApp({ default: 'sync' })).make<ConcurrencyManager>('concurrency');
  });

  afterEach(async () => {
    await manager.dispose();
  });

  it('produces the same results as the isolated drivers', async () => {
    const tasks = {
      constant: () => 42,
      async: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { nested: [1, 2] };
      },
      module: { module: `${fixturesDir}/tasks.mjs`, export: 'add', arguments: [{ a: 20, b: 22 }] },
    };

    const sync = await manager.run(tasks);

    const processResults = await manager.driver('process').run(tasks);
    const workerResults = await manager.driver('worker').run(tasks);

    expect(sync).toEqual(processResults);
    expect(sync).toEqual(workerResults);

    await manager.dispose();
  }, 15000);

  it('runs sequentially in the parent (no overlap)', async () => {
    const order: string[] = [];
    const started = performance.now();

    await manager.run([
      async () => {
        await sleep(80);
        order.push('first');
      },
      async () => {
        order.push('second');
      },
    ]);

    expect(order).toEqual(['first', 'second']);
    expect(performance.now() - started).toBeGreaterThanOrEqual(75);
  });

  it('uses the same error contract for failures and timeouts', async () => {
    await expect(
      manager.run({
        boom: () => {
          throw new Error('sync boom');
        },
      })
    ).rejects.toThrow(/sync boom/);

    const failure = await manager.run({ boom: () => undefined }).then(
      () => null,
      (error: unknown) => error
    );

    // (the value contract) - a resolved task answers normally
    expect(failure).toBeNull();

    const timeout = await manager.run({ slow: async () => sleep(500) }, 0.05).then(
      () => null,
      (error: unknown) => error
    );

    expect(timeout).toBeInstanceOf(TaskTimedOutException);
    expect((timeout as TaskTimedOutException).taskKey).toBe('slow');
  });

  it('rejects malformed tasks through the same serialization contract', async () => {
    await expect(manager.run([42 as any])).rejects.toBeInstanceOf(TaskSerializationException);
  });

  it('still lets captured closures run in the parent', async () => {
    const secret = 'in-scope';

    expect(await manager.run([() => secret])).toEqual(['in-scope']);
  });
});

describe('serialization edge cases', () => {
  let manager: ConcurrencyManager;

  beforeEach(async () => {
    manager = (await concurrencyApp({ default: 'worker' })).make<ConcurrencyManager>('concurrency');
  });

  afterEach(async () => {
    await manager.dispose();
  });

  it('rejects native code as a task source', async () => {
    await expect(manager.run([Math.max])).rejects.toMatchObject({
      name: 'TaskSerializationException',
      problem: 'unsupported-function',
    });
  });

  it('accepts self-contained functions using ambient Node globals', async () => {
    const [info] = (await manager.run([
      () => ({
        pid: process.pid > 0,
        json: JSON.stringify({ ok: 1 }),
        math: Math.round(1.4),
        cloned: structuredClone({ a: 1 }).a,
      }),
    ])) as [Record<string, boolean | number>];

    expect(info).toEqual({ pid: true, json: '{"ok":1}', math: 1, cloned: 1 });
  }, 15000);

  it('rejects non-transferable values nested inside results (process)', async () => {
    // No imports inside the task: vitest SSR-transformed module bindings are
    // themselves captured state, so this uses ambient globals only. A pending
    // Promise cannot cross the JSON envelope boundary.
    await expect(manager.driver('process').run([() => ({ live: new Promise(() => undefined) })])).rejects.toMatchObject(
      { name: 'TaskSerializationException', problem: 'unserializable-result' }
    );

    // nothing left running
    expect(manager.activeCount()).toBe(0);
  }, 15000);
});
