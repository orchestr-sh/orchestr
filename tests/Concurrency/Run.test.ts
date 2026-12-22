/**
 * Concurrency::run result contract
 *
 * Positional results for arrays, same-key results for keyed records, order
 * preserved when tasks finish out of sequence - asserted identically across
 * the sync, worker, and process drivers (sync parity is the ticket's test
 * requirement) and through the manager/facade default resolution.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConcurrencyManager } from '@/Concurrency/ConcurrencyManager';
import { concurrencyApp, fixturesDir } from './support';

const drivers = ['sync', 'worker', 'process'] as const;

describe.each(drivers)('Concurrency run contract (%s driver)', (driver) => {
  let app: Awaited<ReturnType<typeof concurrencyApp>>;
  let manager: ConcurrencyManager;

  beforeEach(async () => {
    app = await concurrencyApp({ default: driver });
    manager = app.make<ConcurrencyManager>('concurrency');
  });

  afterEach(async () => {
    await manager.dispose();
  });

  it('returns positional results for an array of tasks', async () => {
    const results = await manager.run([() => 'first', async () => 'second', async () => 3]);

    expect(results).toEqual(['first', 'second', 3]);
  });

  it('returns the same keys for a keyed record of tasks', async () => {
    const results = await manager.run({
      users: () => 10,
      orders: async () => 7,
      nested: () => ({ ok: true }),
    });

    expect(results).toEqual({ users: 10, orders: 7, nested: { ok: true } });
    expect(Object.keys(results as Record<string, unknown>)).toEqual(['users', 'orders', 'nested']);
  });

  it('keeps positions stable when tasks finish out of order', async () => {
    const results = await manager.run(
      [
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 120));
          return 'slow';
        },
        () => 'fast',
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return 'medium';
        },
      ],
      30
    );

    expect(results).toEqual(['slow', 'fast', 'medium']);
  });

  it('accepts a bare single task and answers with a one-element list', async () => {
    expect(await manager.run(() => 'only')).toEqual(['only']);
  });

  it('runs module tasks with structured-clone-safe arguments', async () => {
    const results = await manager.run({
      sum: { module: `${fixturesDir}/tasks.mjs`, export: 'add', arguments: [{ a: 2, b: 3 }] },
      hello: { module: `${fixturesDir}/tasks.mjs`, export: 'greeting', arguments: ['sam'] },
    });

    expect(results).toEqual({ sum: 5, hello: 'hello sam' });
  });

  it('accepts a relative module path resolved against the app base path', async () => {
    const results = await manager.run([
      { module: 'tests/Concurrency/fixtures/tasks.mjs', export: 'add', arguments: [{ a: 1, b: 1 }] },
    ]);

    expect(results).toEqual([2]);
  });

  it('reports a missing module export explicitly', async () => {
    await expect(manager.run([{ module: `${fixturesDir}/tasks.mjs`, export: 'nonexistent' }])).rejects.toThrow(
      /has no callable export \[nonexistent\]/
    );
  });
});

describe('Concurrency manager defaults', () => {
  it('resolves drivers lazily and caches them', async () => {
    const app = await concurrencyApp({ default: 'sync' });
    const manager = app.make<ConcurrencyManager>('concurrency');

    expect(manager.driver()).toBe(manager.driver());
    expect(manager.driver('worker')).not.toBe(manager.driver('sync'));

    await manager.dispose();
  });
});
