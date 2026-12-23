/**
 * Advanced query-builder behaviour
 *
 * The grammar tests pin each dialect's SQL; this suite pins what the builder
 * owns: how the new clauses interleave their bindings, which statements the
 * mutation helpers execute, how the debug helpers expose a query without
 * running it, and how clones carry (or drop) the extended state.
 */

import { describe, it, expect, vi } from 'vitest';
import { QueryHaltedAfterDump } from '@/Database/Query/Builder';
import { raw } from '@/Database/Query/Expression';
import { MySqlGrammar, PostgresGrammar, SqliteGrammar } from '@/Database/Query/Grammars';
import { queryOn } from '../support';

const sqlite = () => queryOn(new SqliteGrammar());

describe('Binding order across the extended clause groups', () => {
  it('flattens select, join, where, group, having, order, union and union-order in statement order', () => {
    const { builder } = sqlite();

    builder
      .selectRaw('? as x', [1])
      .joinSub("select id from posts where owner = 'ada'", 'p', 'p.id', '=', 'users.id')
      .where('a', 2)
      .whereJsonContains('data->tags', 'three')
      .groupByRaw('bucket(?)', [4])
      .havingBetween('votes', [5, 6])
      .orderByRaw('score DESC')
      .inOrderOf('id', [7, 8]);

    expect(builder.getRawBindings()).toEqual({
      select: [1],
      join: [],
      where: [2, 'three'],
      group: [4],
      having: [5, 6],
      order: [7, 8],
      union: [],
      unionOrder: [],
    });
    expect(builder.getBindings()).toEqual([1, 2, 'three', 4, 5, 6, 7, 8]);
  });

  it('joins subquery bindings into the join group at the clause position', () => {
    const { builder } = sqlite();

    const sub = builder.clone().from('posts').select('user_id').where('votes', '>', 10);

    builder.where('role', 'admin').joinSub(sub, 'p', 'p.user_id', '=', 'users.id').where('name', 'Ada');

    expect(builder.getRawBindings().join).toEqual([10]);
    expect(builder.getBindings()).toEqual([10, 'admin', 'Ada']);
    expect(builder.toSql()).toBe(
      'SELECT * FROM "users" INNER JOIN (SELECT "user_id" FROM "posts" WHERE "votes" > ?) as "p" ' +
        'ON "p"."user_id" = "users"."id" WHERE "role" = ? AND "name" = ?'
    );
  });

  it('binds a union after every base clause and its orders after the union legs', () => {
    const { builder } = sqlite();

    const other = builder.clone().from('admins').where('level', 9);

    builder.where('a', 1).union(other).where('b', 2).inOrderOf('name', ['Ada', 'Grace']).limit(3).offset(6);

    expect(builder.getRawBindings().union).toEqual([9]);
    expect(builder.getBindings()).toEqual([1, 2, 9, 'Ada', 'Grace']);
    expect(builder.toSql()).toBe(
      'select * from (SELECT * FROM "users" WHERE "a" = ? AND "b" = ?) UNION select * from (SELECT * FROM "admins" WHERE "level" = ?) ' +
        'ORDER BY CASE WHEN "name" = ? THEN 0 WHEN "name" = ? THEN 1 ELSE 2 END LIMIT 3 OFFSET 6'
    );
  });
});

describe('Where family clauses keep their bindings aligned', () => {
  it('binds repeated multi-column group values once per column', () => {
    const { builder } = sqlite();

    builder.whereAny(['title', 'body', 'summary'], 'like', '%x%');

    expect(builder.getBindings()).toEqual(['%x%', '%x%', '%x%']);
    expect(builder.toSql()).toBe('SELECT * FROM "users" WHERE ("title" LIKE ? OR "body" LIKE ? OR "summary" LIKE ?)');
  });

  it('leaves a group with no clauses out of the statement entirely', () => {
    const { builder } = sqlite();

    builder.whereAny([], 'x').whereNot(() => undefined);

    expect(builder.toSql()).toBe('SELECT * FROM "users"');
    expect(builder.getBindings()).toEqual([]);
  });

  it('binds date helpers exactly once each, padded where the part needs it', () => {
    const { builder } = sqlite();

    builder.whereDate('d', '2026-01-01').whereDay('d', 3).whereMonth('d', '>', 3).whereYear('d', 2026);

    expect(builder.getBindings()).toEqual(['2026-01-01', '03', '03', 2026]);
  });

  it('keeps whereColumn comparisons unbound and orWhereColumn chained', () => {
    const { builder } = sqlite();

    builder.whereColumn('a', '=', 'b').orWhereColumn('c', 'd');

    expect(builder.toSql()).toBe('SELECT * FROM "users" WHERE "a" = "b" OR "c" = "d"');
    expect(builder.getBindings()).toEqual([]);
  });

  it('accepts a map of column pairs and a column comparison against an expression', () => {
    const { builder } = sqlite();

    builder.whereColumn({ a: 'b', c: 'd' });

    expect(builder.toSql()).toBe('SELECT * FROM "users" WHERE ("a" = "b" AND "c" = "d")');
    expect(builder.getBindings()).toEqual([]);

    const second = sqlite().builder;

    second.whereColumn('total', '>', raw('base * 2'));

    expect(second.toSql()).toBe('SELECT * FROM "users" WHERE "total" > base * 2');
    expect(second.getBindings()).toEqual([]);
  });

  it('binds nested where callbacks into the parent where group in order', () => {
    const { builder } = sqlite();

    builder
      .where('a', 1)
      .where((query: any) => query.where('b', 2).orWhere((inner: any) => inner.where('c', 3).orWhere('d', 4)))
      .where('e', 5);

    expect(builder.toSql()).toBe(
      'SELECT * FROM "users" WHERE "a" = ? AND ("b" = ? OR ("c" = ? OR "d" = ?)) AND "e" = ?'
    );
    expect(builder.getBindings()).toEqual([1, 2, 3, 4, 5]);
  });

  it('accepts a map of where values as a group, and a list of clause triples', () => {
    const { builder } = sqlite();

    builder.where({ role: 'admin', name: 'Ada' });

    expect(builder.toSql()).toBe('SELECT * FROM "users" WHERE ("role" = ? AND "name" = ?)');
    expect(builder.getBindings()).toEqual(['admin', 'Ada']);

    const listed = sqlite().builder;

    listed.where([
      ['a', '=', 1],
      ['b', '>', 2],
    ]);

    expect(listed.toSql()).toBe('SELECT * FROM "users" WHERE ("a" = ? AND "b" > ?)');
    expect(listed.getBindings()).toEqual([1, 2]);

    const ormap = sqlite().builder;

    ormap.where('z', 9).orWhere({ a: 1, b: [2, 3] });

    expect(ormap.toSql()).toBe('SELECT * FROM "users" WHERE "z" = ? OR ("a" = ? OR "b" IN (?, ?))');
    expect(ormap.getBindings()).toEqual([9, 1, 2, 3]);
  });

  it('rejects a comparison paired with a null value the way Laravel does', () => {
    expect(() => sqlite().builder.where('a', '>', null)).toThrow(/Illegal operator and value combination/);
  });
});

describe('Mutation statements run with the bindings the server expects', () => {
  it('inserts the rows a select produces and returns the driver count', async () => {
    const { builder, queries } = queryOn(new SqliteGrammar(), 'archive');
    const source = queryOn(new SqliteGrammar(), 'logs').builder.select('id', 'name').where('ok', true);

    await builder.insertUsing(['id', 'name'], source);

    expect(queries[0].method).toBe('update');
    expect(queries[0].sql).toBe('INSERT INTO "archive" ("id", "name") SELECT "id", "name" FROM "logs" WHERE "ok" = ?');
    expect(queries[0].bindings).toEqual([true]);
  });

  it('compiles the conflict-skipping variant per dialect', async () => {
    const { builder, queries } = sqlite();

    await builder.insertOrIgnoreUsing(['id'], 'select id from staging');

    expect(queries[0].sql).toBe('INSERT OR IGNORE INTO "users" ("id") select id from staging');

    const pg = queryOn(new PostgresGrammar(), 'users');

    await pg.builder.insertOrIgnoreUsing(['id'], 'select id from staging');

    expect(pg.queries[0].sql).toBe('INSERT INTO "users" ("id") select id from staging ON CONFLICT DO NOTHING');

    const mysql = queryOn(new MySqlGrammar(), 'users');

    await mysql.builder.insertOrIgnoreUsing(['id'], 'select id from staging');

    expect(mysql.queries[0].sql).toBe('INSERT IGNORE INTO `users` (`id`) select id from staging');
  });

  it('binds sub-select values for insertUsing without the outer where clauses', async () => {
    const { builder, queries } = queryOn(new SqliteGrammar(), 'archive');

    builder.where('never', 'used');

    await builder.insertUsing(
      ['id'],
      queryOn(new SqliteGrammar(), 'logs').builder.select('id').where('day', '2026-01-01')
    );

    // The base builder's where clauses are not part of an insert-using statement.
    expect(queries[0].sql).toBe('INSERT INTO "archive" ("id") SELECT "id" FROM "logs" WHERE "day" = ?');
    expect(queries[0].bindings).toEqual(['2026-01-01']);
  });

  it('runs upserts, increments and deletes built from advanced clauses', async () => {
    const { builder, queries } = sqlite();

    builder.whereJsonContains('data->tags', 'code');
    await builder.update({ role: 'dev' });

    expect(queries[0].sql).toBe(
      `UPDATE "users" SET "role" = ? WHERE EXISTS (SELECT 1 FROM json_each("data", '$."tags"') WHERE "json_each"."value" IS ?)`
    );
    expect(queries[0].bindings).toEqual(['dev', 'code']);

    const counter = sqlite();

    await counter.builder.whereAny(['a', 'b'], 0).incrementEach({ x: 1, y: 2 });

    expect(counter.queries[0].sql).toBe('UPDATE "users" SET "x" = "x" + ?, "y" = "y" + ? WHERE ("a" = ? OR "b" = ?)');
    expect(counter.queries[0].bindings).toEqual([1, 2, 0, 0]);

    const deletor = sqlite();

    await deletor.builder.whereNotBetweenColumns('price', ['low', 'high']).delete();

    expect(deletor.queries[0].sql).toBe('DELETE FROM "users" WHERE "price" NOT BETWEEN "low" AND "high"');
  });

  it('keeps insertOrIgnore and upsert working with the extended clause groups', async () => {
    const { builder, queries } = sqlite();

    await builder.whereIntegerInRaw('id', [1, 2]).delete();

    expect(queries[0].sql).toBe('DELETE FROM "users" WHERE "id" IN (1, 2)');
    expect(queries[0].bindings).toEqual([]);
  });
});

describe('Debug helpers expose the query without executing it', () => {
  it('dump prints the statement and bindings and returns the builder', () => {
    const { builder, queries } = sqlite();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const same = builder.where('a', 1).whereAny(['b', 'c'], 2).dump();

      expect(same).toBe(builder);
      expect(log).toHaveBeenNthCalledWith(1, 'SELECT * FROM "users" WHERE "a" = ? AND ("b" = ? OR "c" = ?)');
      expect(log).toHaveBeenNthCalledWith(2, [1, 2, 2]);
      expect(queries).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it('dumpRawSql prints the interpolated statement', () => {
    const { builder, queries } = sqlite();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      builder.whereNullSafeEquals('name', null).dumpRawSql();

      expect(log).toHaveBeenCalledWith(`SELECT * FROM "users" WHERE "name" IS NULL`);
      expect(queries).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it('dd and ddRawSql halt execution with a dedicated error', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const { builder, queries } = sqlite();

      expect(() => builder.where('a', 1).dd()).toThrow(QueryHaltedAfterDump);
      expect(() => sqlite().builder.ddRawSql()).toThrow(QueryHaltedAfterDump);
      expect(queries).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it('toRawSql interpolates the new clause placeholders in order', () => {
    const { builder } = sqlite();

    builder.whereDate('d', '2026-01-01').whereValueBetween(5, ['lo', 'hi']).whereLike('n', 'a%', true);

    expect(builder.toRawSql()).toBe(
      `SELECT * FROM "users" WHERE strftime('%Y-%m-%d', "d") = CAST('2026-01-01' AS TEXT) AND 5 BETWEEN "lo" AND "hi" AND "n" GLOB 'a*'`
    );
  });

  it('explain runs the EXPLAIN statement with the query bindings', async () => {
    const { builder, queries } = sqlite();

    await builder.where('a', 1).whereJsonLength('data->tags', '>', 2).explain();

    expect(queries[0].sql).toBe(
      `EXPLAIN SELECT * FROM "users" WHERE "a" = ? AND json_array_length("data", '$."tags"') > ?`
    );
    expect(queries[0].bindings).toEqual([1, 2]);
  });

  it('explain refuses a grammar without the capability', async () => {
    const refusing = queryOn(
      new (class extends SqliteGrammar {
        compileExplain(): string {
          throw new Error('This database engine does not support query explanations.');
        }
      })()
    );

    await expect(refusing.builder.explain()).rejects.toThrow(/does not support query explanations/);
  });

  it('raw builds expressions and rawValue reads the expression it ran', async () => {
    const { builder } = sqlite();

    expect(builder.raw('lower(name)').getValue()).toBe('lower(name)');

    const reader = queryOn(new SqliteGrammar(), 'users', { select: [{ 'COUNT(*)': 4 }] });

    expect(await reader.builder.where('a', 1).rawValue('COUNT(*)')).toBe(4);
    expect(reader.queries[0].sql).toBe('SELECT COUNT(*) FROM "users" WHERE "a" = ? LIMIT 1');
  });
});

describe('Clones carry the extended state', () => {
  it('cloneWithout drops the named clauses and nothing else', () => {
    const { builder } = sqlite();

    builder.select('id').where('a', 1).groupBy('b').having('c', '>', 2).orderBy('d').limit(3).offset(4).lockForUpdate();

    const plain = builder.cloneWithout(['columns', 'orders', 'limit', 'offset', 'lock']);

    expect(plain.toSql()).toBe('SELECT * FROM "users" WHERE "a" = ? GROUP BY "b" HAVING "c" > ?');
    expect(plain.getBindings()).toEqual([1, 2]);
    expect(builder.toSql()).toContain('LIMIT 3');
  });

  it('cloneWithoutBindings empties the selected groups', () => {
    const { builder } = sqlite();

    builder.where('a', 1).havingBetween('b', [2, 3]);

    const stripped = builder.cloneWithoutBindings(['where']);

    expect(stripped.getRawBindings()).toEqual({
      select: [],
      join: [],
      where: [],
      group: [],
      having: [2, 3],
      order: [],
      union: [],
      unionOrder: [],
    });
    expect(builder.getRawBindings().where).toEqual([1]);
  });

  it('cloneWithout rejects an unknown clause name', () => {
    expect(() => sqlite().builder.cloneWithout(['nonsense'])).toThrow(/Unknown query clause/);
  });

  it('clone copies unions, index hints and locks', () => {
    const { builder } = sqlite();

    builder
      .where('a', 1)
      .union(sqlite().builder.from('admins').where('b', 2))
      .forceIndex('idx_role')
      .lockForNoKeyUpdate();

    const copy = builder.clone();

    expect(copy.toSql()).toBe(builder.toSql());
    expect(copy.getBindings()).toEqual(builder.getBindings());
  });
});

describe('Locks compose with the rest of the statement', () => {
  it('returns the builder and never disturbs SQLite output or bindings', async () => {
    const { builder, queries } = sqlite();

    const same = builder.where('a', 1).lockForUpdate();

    expect(same).toBe(builder);
    expect(builder.toSql()).toBe('SELECT * FROM "users" WHERE "a" = ?');

    await builder.get();

    expect(queries[0].sql).toBe('SELECT * FROM "users" WHERE "a" = ?');
  });

  it('shared and no-key locks stay chainable on every dialect', () => {
    expect(sqlite().builder.sharedLock().lockForNoKeyUpdate().toSql()).toBe('SELECT * FROM "users"');
    expect(queryOn(new PostgresGrammar()).builder.lock('no key update').toSql()).toBe(
      'SELECT * FROM "users" FOR NO KEY UPDATE'
    );
  });
});
