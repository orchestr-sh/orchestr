/**
 * Query builder lazy() tests
 *
 * The builder exposes its chunked read path as clone-and-forPage paging; lazy()
 * streams exactly that path through a LazyCollection so only the pages the
 * consumer actually pulls are ever queried. The recording adapter parses the
 * inlined LIMIT/OFFSET clauses out of each statement, which is what makes the
 * "never loaded the full result set" claim assertable.
 */

import { describe, it, expect, vi } from 'vitest';
import type { DatabaseAdapter } from '@/Database/Contracts/DatabaseAdapter';
import { Builder } from '@/Database/Query/Builder';
import { SqliteGrammar } from '@/Database/Query/Grammars';
import { LazyCollection } from '@/Support/LazyCollection';

interface Row {
  id: number;
}

function rows(count: number): Row[] {
  return Array.from({ length: count }, (_unused, index) => ({ id: index + 1 }));
}

/**
 * A stub adapter serving LIMIT/OFFSET selects out of a fixed row list,
 * recording every statement it executed.
 */
function pagingAdapter(source: Row[]): { adapter: DatabaseAdapter; statements: string[] } {
  const statements: string[] = [];

  const adapter = {
    select: vi.fn(async (sql: string) => {
      statements.push(sql);

      const limit = Number(/\bLIMIT (\d+)/i.exec(sql)?.[1] ?? source.length);
      const offset = Number(/\bOFFSET (\d+)/i.exec(sql)?.[1] ?? 0);

      return source.slice(offset, offset + limit);
    }),
  } as unknown as DatabaseAdapter;

  return { adapter, statements };
}

describe('Query Builder lazy()', () => {
  it('collects the whole result set page by page', async () => {
    const { adapter, statements } = pagingAdapter(rows(10));
    const builder = new Builder(adapter, new SqliteGrammar()).from('users');

    const collected = await builder.lazy(4).allAsync();

    expect(collected.map((row) => row.id)).toEqual(rows(10).map((row) => row.id));
    expect(statements).toHaveLength(3);
    expect(statements[1]).toMatch(/LIMIT 4 OFFSET 4/i);
  });

  it('does not query the next page when the consumer stops early', async () => {
    const { adapter, statements } = pagingAdapter(rows(10));
    const builder = new Builder(adapter, new SqliteGrammar()).from('users');

    const first: Row[] = [];
    for await (const row of builder.lazy(4)) {
      first.push(row);

      if (first.length === 3) {
        break;
      }
    }

    expect(first.map((row) => row.id)).toEqual([1, 2, 3]);
    expect(statements).toHaveLength(1);
  });

  it('takeAsync pulls whole pages only as far as the consumer asks', async () => {
    const { adapter, statements } = pagingAdapter(rows(10));
    const builder = new Builder(adapter, new SqliteGrammar()).from('users');

    expect(await builder.lazy(4).takeAsync(3).allAsync()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(statements).toHaveLength(1);
  });

  it('eachAsync stops the stream when the callback returns false', async () => {
    const { adapter, statements } = pagingAdapter(rows(10));
    const builder = new Builder(adapter, new SqliteGrammar()).from('users');

    const seen: number[] = [];
    await builder.lazy(4).eachAsync((row) => {
      seen.push(row.id);

      return row.id < 5;
    });

    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(statements).toHaveLength(2);
  });

  it('collectAsync keeps an empty result set empty with one query', async () => {
    const { adapter, statements } = pagingAdapter([]);
    const builder = new Builder(adapter, new SqliteGrammar()).from('users');

    const collected = await builder.lazy(4).collectAsync();

    expect(collected.all()).toEqual([]);
    expect(statements).toHaveLength(1);
  });

  it('lazy() hands back a LazyCollection that refuses sync consumption', () => {
    const { adapter } = pagingAdapter(rows(2));
    const builder = new Builder(adapter, new SqliteGrammar()).from('users');

    const lazy = builder.lazy();

    expect(lazy).toBeInstanceOf(LazyCollection);
    expect(() => lazy.all()).toThrow(/async source/);
  });

  it('propagates adapter errors to the consumer', async () => {
    const adapter = {
      select: vi.fn(async () => {
        throw new Error('connection dropped');
      }),
    } as unknown as DatabaseAdapter;
    const builder = new Builder(adapter, new SqliteGrammar()).from('users');

    await expect(builder.lazy(4).allAsync()).rejects.toThrow('connection dropped');
  });

  describe('against a real SQLite connection', () => {
    it('pages through rows without ever loading the full result set', async () => {
      const { DrizzleAdapter } = await import('@/Database/Adapters/DrizzleAdapter');
      const { Connection } = await import('@/Database/Connection');
      const { WITH_BETTER_SQLITE } = await import('../../support');

      if (!WITH_BETTER_SQLITE) {
        return;
      }

      const adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
      await adapter.connect();
      await adapter.query('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');

      for (let index = 1; index <= 5; index++) {
        await adapter.query('INSERT INTO users (name) VALUES (?)', [`user-${index}`]);
      }

      const statements: string[] = [];
      const originalSelect = adapter.select.bind(adapter) as (sql: string, bindings?: any[]) => Promise<any>;
      adapter.select = (async (sql: string, bindings?: any[]) => {
        statements.push(sql);

        return originalSelect(sql, bindings);
      }) as typeof adapter.select;

      const connection = new Connection(adapter, { driver: 'better-sqlite3', database: ':memory:' });

      const collected = await connection.table('users').orderBy('id').lazy(2).allAsync();
      expect(collected.map((row: any) => row.name)).toEqual(['user-1', 'user-2', 'user-3', 'user-4', 'user-5']);
      expect(statements).toHaveLength(3);

      statements.length = 0;

      const first: any[] = [];
      for await (const row of connection.table('users').orderBy('id').lazy(2)) {
        first.push(row);

        if (first.length === 2) {
          break;
        }
      }

      expect(first.map((row) => row.name)).toEqual(['user-1', 'user-2']);
      expect(statements).toHaveLength(1);

      await adapter.disconnect();
    });
  });
});
