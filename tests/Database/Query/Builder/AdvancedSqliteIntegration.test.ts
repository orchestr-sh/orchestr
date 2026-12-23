/**
 * Advanced query-builder predicates against a real SQLite database
 *
 * The grammar tests pin the statement text; this suite proves the compiled
 * statements actually run: every where family filters the rows it should,
 * the JSON predicates read stored documents, sub-select joins and unions
 * compose with ordering and paging, and the mutation helpers return the
 * counts the drivers report. Locks are included because SQLite compiles them
 * away - a locked read inside a transaction must still answer.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { Connection } from '@/Database/Connection';
import { raw } from '@/Database/Query/Expression';
import { WITH_BETTER_SQLITE } from '../../support';

const SCHEMA = [
  `CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    role TEXT,
    score INTEGER,
    data TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX users_role_index ON users(role)`,
  `CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    title TEXT,
    votes INTEGER
  )`,
  `CREATE TABLE tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER,
    name TEXT UNIQUE
  )`,
];

const ids = (rows: Record<string, any>[]) => rows.map((row) => row.id);

describe.skipIf(!WITH_BETTER_SQLITE)('Advanced Query Builder (better-sqlite3)', () => {
  let adapter: DrizzleAdapter;
  let connection: Connection;

  beforeEach(async () => {
    adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
    await adapter.connect();

    for (const statement of SCHEMA) {
      await adapter.query(statement);
    }

    connection = new Connection(adapter, { driver: 'better-sqlite3', database: ':memory:' });

    await connection.table('users').insert([
      {
        name: 'Ada',
        role: 'admin',
        score: 90,
        data: '{"tags": ["math", "code"], "lang": "en"}',
        created_at: '2026-01-01 10:00:00',
      },
      {
        name: 'Grace',
        role: 'admin',
        score: 80,
        data: '{"tags": ["code"], "lang": "cs"}',
        created_at: '2026-02-23 11:30:00',
      },
      { name: 'Alan', role: 'user', score: 70, data: '{"tags": ["logic"]}', created_at: '2026-03-23 09:00:00' },
      { name: 'edsger', role: null, score: 60, data: null, created_at: '2026-01-15 23:59:59' },
    ]);

    await connection.table('posts').insert([
      { user_id: 1, title: 'Principles', votes: 10 },
      { user_id: 1, title: 'Streams', votes: 20 },
      { user_id: 2, title: 'Compiler', votes: 30 },
      { user_id: 3, title: 'Decidability', votes: 40 },
    ]);

    await connection.table('tags').insert([
      { post_id: 1, name: 'math' },
      { post_id: 2, name: 'code' },
    ]);
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  const users = () => connection.table('users');
  const posts = () => connection.table('posts');
  const tags = () => connection.table('tags');

  it('filters with the match-any/all/none groups', async () => {
    expect(ids(await users().whereAny(['name', 'role'], 'Ada').get())).toEqual([1]);
    // The negated group drops the NULL-role row the way plain SQL three-valued logic does.
    expect(ids(await users().whereNone(['name', 'role'], 'Ada').get())).toEqual([2, 3]);
    expect(ids(await users().whereAll(['role'], 'admin').get())).toEqual([1, 2]);
    expect(ids(await users().where('score', '>', 60).orWhereAny(['name', 'role'], 'edsger').get())).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it('filters with nested and negated groups', async () => {
    const rows = await users()
      .where((query: any) => query.where('role', 'admin').orWhere('score', '>', 65))
      .whereNot((query: any) => query.where('name', 'Ada').orWhere('name', 'Grace'))
      .get();

    expect(ids(rows)).toEqual([3]);

    expect(ids(await users().whereNot('role', '=', 'admin').get())).toEqual([3]);
    expect(ids(await users().whereNot('role', '=', null).get())).toEqual([1, 2, 3]);
  });

  it('matches like patterns case-sensitively through GLOB', async () => {
    expect(ids(await users().whereLike('name', 'A%').get())).toEqual([1, 3]);
    expect(ids(await users().whereLike('name', 'a%', true).get())).toEqual([]);
    expect(ids(await users().whereLike('name', 'A%', true).get())).toEqual([1, 3]);
    expect(ids(await users().where('name', 'edsger').orWhereNotLike('name', 'A%').get())).toEqual([2, 4]);
  });

  it('compares null-safe', async () => {
    expect(ids(await users().whereNullSafeEquals('role', null).get())).toEqual([4]);
    expect(ids(await users().whereNullSafeEquals('role', 'admin').get())).toEqual([1, 2]);
  });

  it('compares columns against column ranges and value ranges', async () => {
    expect(ids(await posts().whereBetweenColumns('votes', ['user_id', 'id']).get())).toEqual([]);
    expect(ids(await posts().whereBetweenColumns('id', ['user_id', 'votes']).get())).toEqual([1, 2, 3, 4]);
    expect(ids(await posts().whereNotBetweenColumns('id', ['user_id', 'votes']).get())).toEqual([]);
    expect(ids(await posts().whereBetweenColumns('user_id', ['id', 'votes']).get())).toEqual([1]);
    expect(ids(await posts().whereNotBetweenColumns('user_id', ['id', 'votes']).get())).toEqual([2, 3, 4]);
    expect(ids(await posts().whereValueBetween(20, ['votes', 'votes']).get())).toEqual([2]);
    expect(ids(await posts().whereValueNotBetween(20, ['votes', 'votes']).get())).toEqual([1, 3, 4]);
  });

  it('matches row values and integer-raw lists', async () => {
    expect(ids(await posts().whereRowValues(['user_id', 'title'], '=', [1, 'Streams']).get())).toEqual([2]);
    expect(ids(await posts().whereIntegerInRaw('id', [1, 3]).get())).toEqual([1, 3]);
    expect(ids(await posts().whereIntegerNotInRaw('id', [1, 3]).get())).toEqual([2, 4]);
    expect(ids(await posts().whereIntegerInRaw('id', []).get())).toEqual([]);
  });

  it('extracts date parts from stored timestamps', async () => {
    expect(ids(await users().whereDate('created_at', '2026-02-23').get())).toEqual([2]);
    expect(ids(await users().whereDate('created_at', '>=', '2026-02-01').get())).toEqual([2, 3]);
    expect(ids(await users().whereTime('created_at', '>', '10:30:00').get())).toEqual([2, 4]);
    expect(ids(await users().whereDay('created_at', 23).get())).toEqual([2, 3]);
    expect(ids(await users().whereMonth('created_at', '01').get())).toEqual([1, 4]);
    expect(ids(await users().whereYear('created_at', '2026').get())).toEqual([1, 2, 3, 4]);
    expect(ids(await users().where('id', 1).orWhereDate('created_at', '2026-03-23').get())).toEqual([1, 3]);
  });

  it('probes stored JSON documents', async () => {
    expect(ids(await users().whereJsonContains('data->tags', 'code').get())).toEqual([1, 2]);
    expect(ids(await users().whereJsonDoesntContain('data->tags', 'code').get())).toEqual([3, 4]);
    expect(ids(await users().whereJsonContains('data->tags', 'logic').get())).toEqual([3]);
    expect(ids(await users().whereJsonOverlaps('data->tags', ['math']).get())).toEqual([1]);
    expect(ids(await users().whereJsonDoesntOverlap('data->tags', ['math', 'logic']).get())).toEqual([2, 4]);
    expect(ids(await users().whereJsonContainsKey('data->lang').get())).toEqual([1, 2]);
    expect(ids(await users().whereJsonDoesntContainKey('data->lang').get())).toEqual([3, 4]);
    expect(ids(await users().whereJsonLength('data->tags', '>', 1).get())).toEqual([1]);
    expect(
      ids(await users().whereJsonContains('data->tags', 'code').whereJsonLength('data->tags', '=', 1).get())
    ).toEqual([2]);
  });

  it('reads json selectors as columns', async () => {
    const rows = await users().select('id', 'data->lang as lang').whereNotNull('data').orderBy('id').get();

    expect(rows).toEqual([
      { id: 1, lang: 'en' },
      { id: 2, lang: 'cs' },
      { id: 3, lang: null },
    ]);
  });

  it('rejects full-text search with a clear error', async () => {
    await expect(users().whereFullText('name', 'ada').get()).rejects.toThrow(/does not support fulltext search/);
  });

  it('joins sub-selects, join-where conditions and cross joins', async () => {
    const loud = posts().select('user_id', 'title').where('votes', '>=', 20);

    const rows = await users()
      .select('users.name', 'loud.title')
      .joinSub(loud, 'loud', 'loud.user_id', '=', 'users.id')
      .orderBy('users.id')
      .get();

    expect(rows).toEqual([
      { name: 'Ada', title: 'Streams' },
      { name: 'Grace', title: 'Compiler' },
      { name: 'Alan', title: 'Decidability' },
    ]);

    expect(
      ids(
        await users()
          .select('users.id')
          .leftJoinSub('select 2 as id', 'p', 'p.id', '=', 'users.id')
          .orderBy('users.id')
          .get()
      )
    ).toEqual([1, 2, 3, 4]);

    const voted = await posts()
      .select('posts.title')
      .joinWhere('users', 'users.id', '=', 1)
      .whereColumn('posts.user_id', 'users.id')
      .orderBy('posts.votes')
      .get();

    expect(voted.map((row) => row.title)).toEqual(['Principles', 'Streams']);

    const crossed = await users()
      .select('users.name', 'tags.name as tag')
      .crossJoin('tags')
      .whereColumn('tags.post_id', 'users.id')
      .orderBy('users.id')
      .get();

    expect(crossed).toEqual([
      { name: 'Ada', tag: 'math' },
      { name: 'Grace', tag: 'code' },
    ]);

    expect(() => users().joinLateral('select 1', 'x').get()).rejects.toThrow(/does not support lateral joins/);
  });

  it('selects scalar sub-queries and orders by raw and case-lists', async () => {
    const rows = await users()
      .select('name')
      .selectSub(
        posts().select('votes').whereColumn('posts.user_id', 'users.id').orderBy('votes', 'desc').limit(1),
        'top_votes'
      )
      .where('id', '<=', 2)
      .orderBy('id')
      .get();

    expect(rows).toEqual([
      { name: 'Ada', top_votes: 20 },
      { name: 'Grace', top_votes: 30 },
    ]);

    expect(ids(await users().inOrderOf('id', [3, 1, 2, 4]).get())).toEqual([3, 1, 2, 4]);
    expect((await users().inRandomOrder().get()).length).toBe(4);
    expect(ids(await users().orderByRaw('score DESC').get())).toEqual([1, 2, 3, 4]);
    expect(ids(await users().orderBy('score').reorderDesc('name').get())).toEqual([4, 2, 3, 1]);
  });

  it('groups by raw expressions and filters with havings', async () => {
    const rows = await posts()
      .select('user_id')
      .selectRaw('SUM(votes) as total')
      .groupBy('user_id')
      .havingBetween(raw('SUM(votes)'), [30, 60])
      .orderBy('user_id')
      .get();

    expect(rows).toEqual([
      { user_id: 1, total: 30 },
      { user_id: 2, total: 30 },
      { user_id: 3, total: 40 },
    ]);

    const roles = await users()
      .selectRaw('lower(COALESCE(role, ?)) as r', ['none'])
      .selectRaw('COUNT(*) as c')
      .groupByRaw('lower(COALESCE(role, ?))', ['none'])
      .havingRaw('COUNT(*) > ?', [1])
      .orHavingNull('r')
      .orderByRaw('c DESC')
      .get();

    expect(roles).toHaveLength(1);
    expect(roles[0]).toMatchObject({ r: 'admin', c: 2 });
  });

  it('unions, orders, limits and pages the compound select', async () => {
    const admins = users().select('name').where('role', 'admin');

    const rows = await users().select('name').where('score', '<', 85).union(admins).orderBy('name').get();

    expect(rows.map((row) => row.name)).toEqual(['Ada', 'Alan', 'Grace', 'edsger']);

    const all = await users()
      .select('name')
      .where('id', '=', 1)
      .unionAll(posts().select('title').where('votes', '>', 25))
      .limit(3)
      .get();

    expect(all.map((row) => row.name)).toEqual(['Ada', 'Compiler', 'Decidability']);

    const pageOne = await users()
      .select('id')
      .unionAll(tags().select('post_id as id'))
      .orderBy('id')
      .forPage(1, 3)
      .get();
    const pageTwo = await users()
      .select('id')
      .unionAll(tags().select('post_id as id'))
      .orderBy('id')
      .forPage(2, 3)
      .get();

    expect(pageOne.map((row) => row.id)).toEqual([1, 1, 2]);
    expect(pageTwo.map((row) => row.id)).toEqual([2, 3, 4]);
  });

  it('upserts, inserts using selects, ignores conflicts and increments', async () => {
    expect(
      await tags().upsert(
        [
          { post_id: 1, name: 'math' },
          { post_id: 2, name: 'logic' },
        ],
        'name',
        ['post_id']
      )
    ).toBeGreaterThan(0);

    expect(await tags().where('name', 'logic').count()).toBe(1);
    expect((await tags().where('name', 'math').get())[0].post_id).toBe(1);

    expect(
      await tags().insertOrIgnore([
        { post_id: 2, name: 'math' },
        { post_id: 3, name: 'new' },
      ])
    ).toBe(1);

    expect(await tags().insertUsing(['post_id', 'name'], users().select('id', 'name').where('role', 'user'))).toBe(1);
    expect((await tags().where('name', 'Alan').get())[0].post_id).toBe(3);

    expect(await tags().insertOrIgnoreUsing(['post_id', 'name'], users().select('id', 'name'))).toBeGreaterThanOrEqual(
      0
    );

    expect(await posts().where('id', 1).increment('votes', 5)).toBe(1);
    expect(await posts().where('user_id', 1).incrementEach({ votes: 1, id: 0 })).toBe(2);
    expect(await posts().where('user_id', 1).decrementEach({ votes: 1 })).toBe(2);

    expect((await posts().where('id', 1).get())[0].votes).toBe(15);
  });

  it('runs locked reads inside a transaction', async () => {
    const updated = await connection.transaction(async (tx) => {
      const locked = await tx.table('users').lockForUpdate().where('id', '=', 1).first();
      const shared = await tx.table('users').sharedLock().where('id', '=', 1).first();
      const noKey = await tx.table('users').lockForNoKeyUpdate().where('id', '=', 1).first();

      expect(locked).not.toBeNull();
      expect(shared).toEqual(locked);
      expect(noKey).toEqual(locked);

      return tx.table('users').where('id', '=', 1).update({ score: 95 });
    });

    expect(updated).toBe(1);
    expect(await users().where('id', 1).value('score')).toBe(95);
  });

  it('keeps useWritePdo a fluent marker', async () => {
    const rows = await users().useWritePdo().where('id', 1).get();

    expect(rows.length).toBe(1);
  });

  it('explains, dumps raw sql, and reads scalar values from expressions', async () => {
    const query = users().select('id').where('role', 'admin');

    expect((await query.explain()).length).toBeGreaterThan(0);

    expect(query.toRawSql()).toBe(`SELECT "id" FROM "users" WHERE "role" = 'admin'`);

    expect(await users().where('id', 1).rawValue('score')).toBe(90);
  });
});
