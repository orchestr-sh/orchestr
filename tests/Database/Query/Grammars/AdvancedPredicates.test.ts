/**
 * Advanced predicate, join, compound, ordering and locking grammar coverage
 *
 * Each dialect test pins the exact statement and the binding order for the
 * clause families the builder can produce, so a driver can only be changed by
 * changing SQL a server would reject loudly. Combinations the engine does not
 * have must throw instead of emitting that SQL, and those refusals are pinned
 * here too.
 * Laravel 13.48: Illuminate/Database/Query/Builder.php and Query/Grammars/*.php
 */

import { describe, it, expect } from 'vitest';
import { raw } from '@/Database/Query/Expression';
import { MariaDbGrammar, MySqlGrammar, PostgresGrammar, QueryGrammar, SqliteGrammar } from '@/Database/Query/Grammars';
import { queryOn, queryState } from '../support';

const sqlite = () => queryOn(new SqliteGrammar()).builder;
const mysql = () => queryOn(new MySqlGrammar()).builder;
const postgres = () => queryOn(new PostgresGrammar()).builder;

/**
 * A grammar that overrides nothing: every dialect-specific clause has to
 * refuse here rather than emit SQL a server would reject.
 */
class GenericGrammar extends QueryGrammar {
  protected readonly wrapGlyph = '"';
}

const generic = () => queryOn(new GenericGrammar()).builder;

describe('SqliteGrammar advanced predicates', () => {
  it('compiles the match-any/all/none families as groups', () => {
    expect(sqlite().whereAny(['title', 'body'], 'like', '%laravel%').toSql()).toBe(
      'SELECT * FROM "users" WHERE ("title" LIKE ? OR "body" LIKE ?)'
    );
    expect(sqlite().whereAll(['a', 'b'], '>', 4).toSql()).toBe('SELECT * FROM "users" WHERE ("a" > ? AND "b" > ?)');
    expect(sqlite().whereNone(['title', 'body'], 'x').toSql()).toBe(
      'SELECT * FROM "users" WHERE NOT ("title" = ? OR "body" = ?)'
    );
    expect(sqlite().where('z', 0).orWhereAny(['a', 'b'], 'Ada').toSql()).toBe(
      'SELECT * FROM "users" WHERE "z" = ? OR ("a" = ? OR "b" = ?)'
    );
    expect(sqlite().where('z', 0).orWhereNone(['a', 'b'], 2).toSql()).toBe(
      'SELECT * FROM "users" WHERE "z" = ? OR NOT ("a" = ? OR "b" = ?)'
    );
  });

  it('binds every repeated value of a multi-column group in clause order', () => {
    const builder = sqlite();

    builder.whereAny(['a', 'b'], 'x').whereAll(['c'], 'y');

    expect(builder.getBindings()).toEqual(['x', 'x', 'y']);
  });

  it('compiles nested and negated groups to any depth', () => {
    expect(
      sqlite()
        .where((query: any) => query.where('a', 1).orWhere('b', 2))
        .where('c', 3)
        .toSql()
    ).toBe('SELECT * FROM "users" WHERE ("a" = ? OR "b" = ?) AND "c" = ?');

    expect(
      sqlite()
        .whereNot((query: any) => query.where((inner: any) => inner.where('a', 1).orWhere('b', 2)).where('c', 3))
        .toSql()
    ).toBe('SELECT * FROM "users" WHERE NOT (("a" = ? OR "b" = ?) AND "c" = ?)');
  });

  it('keeps nested-group bindings in the position of the group', () => {
    const builder = sqlite();

    builder.where('a', 0).whereNot((query: any) => query.where('b', 1).orWhereRaw('lower(c) = ?', ['x']));

    expect(builder.toSql()).toBe('SELECT * FROM "users" WHERE "a" = ? AND NOT ("b" = ? OR lower(c) = ?)');
    expect(builder.getBindings()).toEqual([0, 1, 'x']);
  });

  it('compiles negated basic clauses with NOT', () => {
    expect(sqlite().whereNot('status', '=', 'pending').toSql()).toBe('SELECT * FROM "users" WHERE NOT "status" = ?');
    expect(sqlite().where('a', 1).orWhereNot('b', 2).toSql()).toBe(
      'SELECT * FROM "users" WHERE "a" = ? OR NOT "b" = ?'
    );
    expect(sqlite().whereNot('deleted_at', '=', null).toSql()).toBe(
      'SELECT * FROM "users" WHERE "deleted_at" IS NOT NULL'
    );
  });

  it('compiles case-sensitive like through GLOB with a rewritten pattern', () => {
    const cs = sqlite().whereLike('name', '%ada%', true);

    expect(cs.toSql()).toBe('SELECT * FROM "users" WHERE "name" GLOB ?');
    expect(cs.getBindings()).toEqual(['*ada*']);

    expect(sqlite().whereNotLike('name', 'A%_%', true).toSql()).toBe('SELECT * FROM "users" WHERE "name" NOT GLOB ?');
    expect(sqlite().whereLike('name', '%ada%').toSql()).toBe('SELECT * FROM "users" WHERE "name" LIKE ?');
    expect(sqlite().whereNotLike('name', '%ada%').toSql()).toBe('SELECT * FROM "users" WHERE "name" NOT LIKE ?');
  });

  it('compiles null-safe equality with IS', () => {
    expect(sqlite().whereNullSafeEquals('name', 'Ada').toSql()).toBe('SELECT * FROM "users" WHERE "name" IS ?');
    expect(sqlite().where('a', 1).orWhereNullSafeEquals('b', null).toSql()).toBe(
      'SELECT * FROM "users" WHERE "a" = ? OR "b" IS ?'
    );
  });

  it('compiles between-columns and value-between without naming the kind', () => {
    expect(sqlite().whereBetweenColumns('price', ['low', 'high']).toSql()).toBe(
      'SELECT * FROM "users" WHERE "price" BETWEEN "low" AND "high"'
    );
    expect(sqlite().whereNotBetweenColumns('price', ['low', 'high']).toSql()).toBe(
      'SELECT * FROM "users" WHERE "price" NOT BETWEEN "low" AND "high"'
    );
    expect(sqlite().whereValueBetween(5, ['low', 'high']).toSql()).toBe(
      'SELECT * FROM "users" WHERE ? BETWEEN "low" AND "high"'
    );
    expect(sqlite().whereValueNotBetween(5, ['low', 'high']).toSql()).toBe(
      'SELECT * FROM "users" WHERE ? NOT BETWEEN "low" AND "high"'
    );
  });

  it('binds the between-columns values in the statement order of the clause', () => {
    const builder = sqlite();

    builder.where('a', 1).whereValueBetween(2, ['l', 'h']).whereBetweenColumns('p', ['l', 'h']).where('b', 3);

    expect(builder.toSql()).toBe(
      'SELECT * FROM "users" WHERE "a" = ? AND ? BETWEEN "l" AND "h" AND "p" BETWEEN "l" AND "h" AND "b" = ?'
    );
    expect(builder.getBindings()).toEqual([1, 2, 3]);
  });

  it('inlines integer lists and writes the constant for an empty one', () => {
    expect(sqlite().whereIntegerInRaw('id', [1, 2, 3]).toSql()).toBe('SELECT * FROM "users" WHERE "id" IN (1, 2, 3)');
    expect(sqlite().whereIntegerInRaw('id', []).toSql()).toBe('SELECT * FROM "users" WHERE 0 = 1');
    expect(sqlite().whereIntegerNotInRaw('id', []).toSql()).toBe('SELECT * FROM "users" WHERE 1 = 1');
    expect(sqlite().whereIntegerInRaw('id', []).getBindings()).toEqual([]);
  });

  it('truncates numeric-looking values the way Laravel casts them', () => {
    expect(sqlite().whereIntegerInRaw('id', ['8', 9.7]).toSql()).toBe('SELECT * FROM "users" WHERE "id" IN (8, 9)');
    expect(() => sqlite().whereIntegerInRaw('id', ['x'] as any)).toThrow(/Non-numeric value/);
  });

  it('compiles row-value tuples with one binding per element', () => {
    const builder = sqlite();

    builder.whereRowValues(['a', 'b'], '=', [1, 2]).orWhereRowValues(['c'], '>', [3]);

    expect(builder.toSql()).toBe('SELECT * FROM "users" WHERE ("a", "b") = (?, ?) OR ("c") > (?)');
    expect(builder.getBindings()).toEqual([1, 2, 3]);

    expect(() => sqlite().whereRowValues(['a', 'b'], '=', [1])).toThrow(/number of columns must match/);
    expect(() => sqlite().whereRowValues(['a'], 'nope', [1])).toThrow(/Invalid operator passed to whereRowValues/);
  });

  it('extracts date parts with strftime and casts the bound value', () => {
    expect(sqlite().whereDate('created_at', '2026-01-01').toSql()).toBe(
      `SELECT * FROM "users" WHERE strftime('%Y-%m-%d', "created_at") = CAST(? AS TEXT)`
    );
    expect(sqlite().whereTime('created_at', '>', '10:00:00').toSql()).toBe(
      `SELECT * FROM "users" WHERE strftime('%H:%M:%S', "created_at") > CAST(? AS TEXT)`
    );
    expect(sqlite().whereDay('created_at', 5).toSql()).toBe(
      `SELECT * FROM "users" WHERE strftime('%d', "created_at") = CAST(? AS TEXT)`
    );
    expect(sqlite().whereMonth('created_at', '>=', 3).toSql()).toBe(
      `SELECT * FROM "users" WHERE strftime('%m', "created_at") >= CAST(? AS TEXT)`
    );
    expect(sqlite().whereYear('created_at', 2026).toSql()).toBe(
      `SELECT * FROM "users" WHERE strftime('%Y', "created_at") = CAST(? AS TEXT)`
    );
  });

  it('pads day and month values and formats dates, and orders the or-variants', () => {
    const builder = sqlite();

    builder.orWhereDate('d', '=', new Date(Date.UTC(2026, 0, 2)));

    expect(builder.toSql()).toBe('SELECT * FROM "users" WHERE strftime(\'%Y-%m-%d\', "d") = CAST(? AS TEXT)');
    expect(builder.getBindings()).toEqual(['2026-01-02']);

    const padded = sqlite();

    padded.whereDay('d', 5).whereMonth('d', 11);

    expect(padded.getBindings()).toEqual(['05', '11']);
  });
});

describe('MySqlGrammar advanced predicates', () => {
  it('compiles the match families with backtick quoting', () => {
    expect(mysql().whereAny(['title', 'body'], 'like', '%laravel%').toSql()).toBe(
      'SELECT * FROM `users` WHERE (`title` LIKE ? OR `body` LIKE ?)'
    );
    expect(
      mysql()
        .whereNot((query: any) => query.where('a', 1))
        .toSql()
    ).toBe('SELECT * FROM `users` WHERE NOT (`a` = ?)');
  });

  it('spells case-sensitive like as LIKE BINARY', () => {
    expect(mysql().whereLike('name', '%ada%', true).toSql()).toBe('SELECT * FROM `users` WHERE `name` LIKE BINARY ?');
    expect(mysql().whereNotLike('name', '%ada%', true).toSql()).toBe(
      'SELECT * FROM `users` WHERE `name` NOT LIKE BINARY ?'
    );
  });

  it('uses the <=> operator for null-safe equality', () => {
    expect(mysql().whereNullSafeEquals('name', null).toSql()).toBe('SELECT * FROM `users` WHERE `name` <=> ?');
  });

  it('extracts date parts with the MySQL functions', () => {
    expect(mysql().whereDate('created_at', '2026-01-01').toSql()).toBe(
      'SELECT * FROM `users` WHERE DATE(`created_at`) = ?'
    );
    expect(mysql().whereTime('created_at', '>', '10:00:00').toSql()).toBe(
      'SELECT * FROM `users` WHERE TIME(`created_at`) > ?'
    );
    expect(mysql().whereDay('created_at', '05').toSql()).toBe('SELECT * FROM `users` WHERE DAY(`created_at`) = ?');
    expect(mysql().whereMonth('created_at', '>=', '03').toSql()).toBe(
      'SELECT * FROM `users` WHERE MONTH(`created_at`) >= ?'
    );
    expect(mysql().whereYear('created_at', 2026).toSql()).toBe('SELECT * FROM `users` WHERE YEAR(`created_at`) = ?');
  });

  it('compiles inRaw, row-values and between-columns like the base grammar', () => {
    expect(mysql().whereIntegerInRaw('id', [1, 2]).toSql()).toBe('SELECT * FROM `users` WHERE `id` IN (1, 2)');
    expect(mysql().whereRowValues(['a', 'b'], '>', ['x', 'y']).toSql()).toBe(
      'SELECT * FROM `users` WHERE (`a`, `b`) > (?, ?)'
    );
    expect(mysql().whereValueBetween(5, ['low', 'high']).toSql()).toBe(
      'SELECT * FROM `users` WHERE ? BETWEEN `low` AND `high`'
    );
  });
});

describe('PostgresGrammar advanced predicates', () => {
  it('casts the column for like matching and uses ILIKE case-insensitively', () => {
    expect(postgres().whereLike('name', '%ada%').toSql()).toBe('SELECT * FROM "users" WHERE "name"::text ILIKE ?');
    expect(postgres().whereLike('name', '%ada%', true).toSql()).toBe('SELECT * FROM "users" WHERE "name"::text LIKE ?');
    expect(postgres().whereNotLike('name', '%ada%').toSql()).toBe(
      'SELECT * FROM "users" WHERE "name"::text NOT ILIKE ?'
    );
    expect(postgres().whereNotLike('name', '%ada%', true).toSql()).toBe(
      'SELECT * FROM "users" WHERE "name"::text NOT LIKE ?'
    );
  });

  it('keeps the standard null-safe operator', () => {
    expect(postgres().whereNullSafeEquals('name', 'Ada').toSql()).toBe(
      'SELECT * FROM "users" WHERE "name" IS NOT DISTINCT FROM ?'
    );
  });

  it('casts to date/time and extracts the other parts', () => {
    expect(postgres().whereDate('created_at', '2026-01-01').toSql()).toBe(
      'SELECT * FROM "users" WHERE "created_at"::date = ?'
    );
    expect(postgres().whereTime('created_at', '10:00:00').toSql()).toBe(
      'SELECT * FROM "users" WHERE "created_at"::time = ?'
    );
    expect(postgres().whereDay('created_at', '05').toSql()).toBe(
      'SELECT * FROM "users" WHERE extract(day FROM "created_at") = ?'
    );
    expect(postgres().whereMonth('created_at', '03').toSql()).toBe(
      'SELECT * FROM "users" WHERE extract(month FROM "created_at") = ?'
    );
    expect(postgres().whereYear('created_at', '2026').toSql()).toBe(
      'SELECT * FROM "users" WHERE extract(year FROM "created_at") = ?'
    );
  });
});

describe('MariaDbGrammar follows the MySQL spellings it inherits', () => {
  const mariadb = () => queryOn(new MariaDbGrammar()).builder;

  it('compiles LIKE BINARY and the MySQL date functions', () => {
    expect(mariadb().whereLike('name', '%ada%', true).toSql()).toBe('SELECT * FROM `users` WHERE `name` LIKE BINARY ?');
    expect(mariadb().whereDate('created_at', '2026-01-01').toSql()).toBe(
      'SELECT * FROM `users` WHERE DATE(`created_at`) = ?'
    );
  });

  it('refuses lateral joins, unlike MySQL itself', () => {
    expect(() => mysql().joinLateral('select 1', 'x').toSql()).not.toThrow();
    expect(() => mariadb().joinLateral('select 1', 'x').toSql()).toThrow(/does not support lateral joins/);
  });

  it('seeds RAND like MySQL', () => {
    expect(mariadb().inRandomOrder(3).toSql()).toBe('SELECT * FROM `users` ORDER BY RAND(3)');
    expect(() => mariadb().inRandomOrder('abc')).toThrow(/seed value must be numeric/);
  });
});

describe('Subquery joins and cross joins', () => {
  it('parenthesizes the sub-select and binds its parameters before later clauses', () => {
    const { builder, queries } = queryOn(new SqliteGrammar());

    const sub = builder.clone().from('posts').select('user_id').where('votes', '>', 10);

    builder.joinSub(sub, 'p', 'p.user_id', '=', 'users.id').where('users.role', 'admin');

    expect(builder.toSql()).toBe(
      'SELECT * FROM "users" INNER JOIN (SELECT "user_id" FROM "posts" WHERE "votes" > ?) as "p" ' +
        'ON "p"."user_id" = "users"."id" WHERE "users"."role" = ?'
    );
    expect(builder.getBindings()).toEqual([10, 'admin']);

    expect(queries).toEqual([]);
  });

  it('compiles left, right and cross sub-select joins', () => {
    expect(sqlite().leftJoinSub('select id from posts', 'p', 'p.id', 'users.id').toSql()).toBe(
      'SELECT * FROM "users" LEFT JOIN (select id from posts) as "p" ON "p"."id" = "users"."id"'
    );
    expect(sqlite().rightJoinSub('select id from posts', 'p', 'p.id', '=', 'users.id').toSql()).toBe(
      'SELECT * FROM "users" RIGHT JOIN (select id from posts) as "p" ON "p"."id" = "users"."id"'
    );
    expect(sqlite().crossJoinSub('select size from sizes', 's').toSql()).toBe(
      'SELECT * FROM "users" CROSS JOIN (select size from sizes) as "s"'
    );
  });

  it('compiles a bare cross join and a condition on top of it', () => {
    expect(sqlite().crossJoin('sizes').toSql()).toBe('SELECT * FROM "users" CROSS JOIN "sizes"');
    expect(sqlite().crossJoin('sizes', 'users.id', '=', 'sizes.user_id').toSql()).toBe(
      'SELECT * FROM "users" CROSS JOIN "sizes" ON "users"."id" = "sizes"."user_id"'
    );
  });

  it('binds joinWhere values into the join group, ahead of the where group', () => {
    const builder = sqlite();

    builder.joinWhere('posts', 'posts.user_id', '=', 7).where('users.role', 'admin');

    expect(builder.toSql()).toBe(
      'SELECT * FROM "users" INNER JOIN "posts" ON "posts"."user_id" = ? WHERE "users"."role" = ?'
    );
    expect(builder.getBindings()).toEqual([7, 'admin']);

    const inlined = sqlite();

    inlined.joinWhere('posts', 'posts.created_at', '>', raw('now()')).where('a', 1);

    expect(inlined.toSql()).toBe(
      'SELECT * FROM "users" INNER JOIN "posts" ON "posts"."created_at" > now() WHERE "a" = ?'
    );
    expect(inlined.getBindings()).toEqual([1]);
  });

  it('compiles lateral joins where the dialect has them and refuses where it does not', () => {
    expect(mysql().joinLateral('select id from posts where posts.user_id = users.id', 'latest').toSql()).toBe(
      'SELECT * FROM `users` INNER JOIN LATERAL (select id from posts where posts.user_id = users.id) as `latest` ON TRUE'
    );
    expect(postgres().leftJoinLateral('select 1', 'x').toSql()).toBe(
      'SELECT * FROM "users" LEFT JOIN LATERAL (select 1) as "x" ON TRUE'
    );
    expect(() => sqlite().joinLateral('select 1', 'x').toSql()).toThrow(/does not support lateral joins/);
  });
});

describe('Unions compose with ordering, limits and pagination', () => {
  it('parenthesizes each leg and appends the union tail', () => {
    const builder = sqlite();

    builder.where('a', 1).union(sqlite().from('admins').where('b', 2));

    expect(builder.toSql()).toBe(
      'select * from (SELECT * FROM "users" WHERE "a" = ?) UNION select * from (SELECT * FROM "admins" WHERE "b" = ?)'
    );
    expect(builder.getBindings()).toEqual([1, 2]);
  });

  it('routes post-union order, limit and offset to the whole compound select', () => {
    const builder = mysql();

    builder.where('a', 1).unionAll(mysql().from('admins').where('b', 2)).orderBy('name', 'desc').limit(5).offset(10);

    expect(builder.toSql()).toBe(
      '(SELECT * FROM `users` WHERE `a` = ?) UNION ALL (SELECT * FROM `admins` WHERE `b` = ?) ORDER BY `name` DESC LIMIT 5 OFFSET 10'
    );

    const rawOrder = postgres();

    rawOrder.union(postgres().from('admins')).orderByRaw('name COLLATE "C"').limit(3);

    expect(rawOrder.toSql()).toBe(
      '(SELECT * FROM "users") UNION (SELECT * FROM "admins") ORDER BY name COLLATE "C" LIMIT 3'
    );
  });

  it('binds union order values after the union legs', () => {
    const builder = sqlite();

    builder.union(sqlite().from('admins').where('b', 2)).inOrderOf('id', [3, 1]);

    expect(builder.toSql()).toBe(
      'select * from (SELECT * FROM "users") UNION select * from (SELECT * FROM "admins" WHERE "b" = ?) ' +
        'ORDER BY CASE WHEN "id" = ? THEN 0 WHEN "id" = ? THEN 1 ELSE 2 END'
    );
    expect(builder.getBindings()).toEqual([2, 3, 1]);
  });

  it('pages a union with forPage and keeps base orders inside the base leg', () => {
    const builder = sqlite();

    builder.orderBy('id').unionAll(sqlite().from('admins')).forPage(2, 3);

    expect(builder.toSql()).toBe(
      'select * from (SELECT * FROM "users" ORDER BY "id" ASC) UNION ALL select * from (SELECT * FROM "admins") LIMIT 3 OFFSET 3'
    );
  });

  it('reorder clears the union tail as well', () => {
    const builder = sqlite();

    builder.union(sqlite().from('admins')).orderBy('a').reorderDesc('name');

    expect(builder.toSql()).toBe(
      'select * from (SELECT * FROM "users") UNION select * from (SELECT * FROM "admins") ORDER BY "name" DESC'
    );
    expect(builder.getBindings()).toEqual([]);
  });
});

describe('Selection, ordering and grouping helpers', () => {
  it('selects a sub-query and a raw expression under aliases', () => {
    const builder = sqlite();

    builder.selectSub('select count(*) from posts', 'total').where('a', 1);

    expect(builder.toSql()).toBe('SELECT *, (select count(*) from posts) as "total" FROM "users" WHERE "a" = ?');

    expect(sqlite().selectExpression('lower(name)', 'slug').toSql()).toBe(
      'SELECT *, (lower(name)) as "slug" FROM "users"'
    );
  });

  it('binds selectSub parameters between the select and where groups', () => {
    const builder = sqlite();

    builder.selectSub(sqlite().from('posts').select('id').where('votes', '>', 5), 'hot').where('a', 'x');

    expect(builder.getBindings()).toEqual([5, 'x']);
  });

  it('orders by raw SQL, random, and a caller-supplied value list', () => {
    expect(sqlite().orderByRaw('CASE WHEN role = ? THEN 0 ELSE 1 END', ['admin']).toSql()).toBe(
      'SELECT * FROM "users" ORDER BY CASE WHEN role = ? THEN 0 ELSE 1 END'
    );
    expect(sqlite().inRandomOrder().toSql()).toBe('SELECT * FROM "users" ORDER BY RANDOM()');
    expect(mysql().inRandomOrder(42).toSql()).toBe('SELECT * FROM `users` ORDER BY RAND(42)');
    expect(sqlite().inOrderOf('id', [3, 1, 2]).toSql()).toBe(
      'SELECT * FROM "users" ORDER BY CASE WHEN "id" = ? THEN 0 WHEN "id" = ? THEN 1 WHEN "id" = ? THEN 2 ELSE 3 END'
    );
    expect(sqlite().inOrderOf('id', []).toSql()).toBe('SELECT * FROM "users"');
  });

  it('binds inOrderOf values into the order group', () => {
    const builder = sqlite();

    builder.where('a', 1).orderBy('b').inOrderOf('id', ['x', 'y']);

    expect(builder.getBindings()).toEqual([1, 'x', 'y']);
  });

  it('groups by raw SQL with its own bindings, ahead of having', () => {
    const builder = sqlite();

    builder.groupByRaw('YEAR(created_at) + ?', [0]).havingRaw('COUNT(*) > ?', [2]).where('a', 1);

    expect(builder.toSql()).toBe(
      'SELECT * FROM "users" WHERE "a" = ? GROUP BY YEAR(created_at) + ? HAVING COUNT(*) > ?'
    );
    expect(builder.getBindings()).toEqual([1, 0, 2]);
  });

  it('compiles the having family, including or, between and null forms', () => {
    const builder = sqlite();

    builder
      .groupBy('a')
      .havingBetween(raw('SUM(votes)'), [10, 20])
      .orHavingNull('b')
      .havingNotNull('c')
      .havingNotBetween(raw('MAX(votes)'), [1, 2]);

    expect(builder.toSql()).toBe(
      'SELECT * FROM "users" GROUP BY "a" ' +
        'HAVING SUM(votes) BETWEEN ? AND ? OR "b" IS NULL AND "c" IS NOT NULL AND MAX(votes) NOT BETWEEN ? AND ?'
    );
    expect(builder.getBindings()).toEqual([10, 20, 1, 2]);

    expect(sqlite().having('total', '>', 3).orHaving('other', '=', 4).toSql()).toBe(
      'SELECT * FROM "users" HAVING "total" > ? OR "other" = ?'
    );
    expect(sqlite().orHavingRaw('SUM(x) > ?', [1]).toSql()).toBe('SELECT * FROM "users" HAVING SUM(x) > ?');
  });

  it('reorders and adds a descending order', () => {
    expect(sqlite().orderBy('a').reorderDesc('name').toSql()).toBe('SELECT * FROM "users" ORDER BY "name" DESC');
    expect(sqlite().orderByDesc('name').toSql()).toBe('SELECT * FROM "users" ORDER BY "name" DESC');
    expect(sqlite().orderBy('a').reorder().toSql()).toBe('SELECT * FROM "users"');
  });
});

describe('Index hints per dialect', () => {
  it('compiles the hints the dialect has and refuses the ones it does not', () => {
    expect(mysql().forceIndex('idx_role').toSql()).toBe('SELECT * FROM `users` FORCE INDEX (idx_role)');
    expect(mysql().useIndex(['a', 'b']).toSql()).toBe('SELECT * FROM `users` USE INDEX (a, b)');
    expect(mysql().ignoreIndex('idx_role').toSql()).toBe('SELECT * FROM `users` IGNORE INDEX (idx_role)');
    expect(sqlite().forceIndex('idx_role').toSql()).toBe('SELECT * FROM "users" INDEXED BY idx_role');
    expect(sqlite().useIndex('idx_role').toSql()).toBe('SELECT * FROM "users"');
    expect(() => postgres().forceIndex('idx_role').toSql()).toThrow(/does not support index hints/);
  });

  it('rejects an index name that could carry SQL into the statement', () => {
    expect(() => mysql().forceIndex('idx; DROP TABLE users').toSql()).toThrow(/Index name contains invalid characters/);
    expect(() => sqlite().forceIndex('idx" = 1 OR 1=1 --').toSql()).toThrow(/Index name contains invalid characters/);
  });

  it('leaves multi-index and primary hints to the dialect policy', () => {
    expect(sqlite().forceIndex(['a', 'b']).toSql()).toBe('SELECT * FROM "users"');
    expect(sqlite().forceIndex('primary').toSql()).toBe('SELECT * FROM "users"');
  });

  it('places the hint after the table and only in selects', async () => {
    const builder = mysql();

    builder.forceIndex('idx_role').where('role', 'admin');

    expect(builder.toSql()).toBe('SELECT * FROM `users` FORCE INDEX (idx_role) WHERE `role` = ?');

    const { builder: writer, queries } = queryOn(new MySqlGrammar());

    await writer.forceIndex('idx_role').where('a', 1).update({ b: 2 });

    expect(queries[0].sql).toBe('UPDATE `users` SET `b` = ? WHERE `a` = ?');
  });
});

describe('Locking modes', () => {
  it('compiles row locks where the engine has them', () => {
    expect(mysql().lockForUpdate().toSql()).toBe('SELECT * FROM `users` FOR UPDATE');
    expect(mysql().sharedLock().toSql()).toBe('SELECT * FROM `users` LOCK IN SHARE MODE');
    expect(mysql().lockForNoKeyUpdate().toSql()).toBe('SELECT * FROM `users` FOR UPDATE');
    expect(postgres().lockForUpdate().toSql()).toBe('SELECT * FROM "users" FOR UPDATE');
    expect(postgres().sharedLock().toSql()).toBe('SELECT * FROM "users" FOR SHARE');
    expect(postgres().lockForNoKeyUpdate().toSql()).toBe('SELECT * FROM "users" FOR NO KEY UPDATE');
  });

  it('leaves no lock text on SQLite, which locks whole transactions instead', () => {
    expect(sqlite().lockForUpdate().toSql()).toBe('SELECT * FROM "users"');
    expect(sqlite().sharedLock().toSql()).toBe('SELECT * FROM "users"');
    expect(sqlite().lockForNoKeyUpdate().toSql()).toBe('SELECT * FROM "users"');
  });

  it('locks with the plain lock() spelling too', () => {
    expect(mysql().lock().toSql()).toBe('SELECT * FROM `users` FOR UPDATE');
    expect(mysql().lock('share').toSql()).toBe('SELECT * FROM `users` LOCK IN SHARE MODE');
    expect(postgres().lock(true).toSql()).toBe('SELECT * FROM "users" FOR UPDATE');
    expect(postgres().lock(false).toSql()).toBe('SELECT * FROM "users" FOR SHARE');
  });
});

describe('Explain support', () => {
  it('prefixes the compiled select on every dialect that answers EXPLAIN', () => {
    const state = queryState();

    expect(new SqliteGrammar().compileExplain(state)).toBe('EXPLAIN SELECT * FROM "users"');
    expect(new MySqlGrammar().compileExplain(state)).toBe('EXPLAIN SELECT * FROM `users`');
    expect(new PostgresGrammar().compileExplain(state)).toBe('EXPLAIN SELECT * FROM "users"');
    expect(new MariaDbGrammar().compileExplain(state)).toBe('EXPLAIN SELECT * FROM `users`');
    expect(new SqliteGrammar().supportsExplain()).toBe(true);
    expect(new MySqlGrammar().supportsExplain()).toBe(true);
    expect(new PostgresGrammar().supportsExplain()).toBe(true);
  });

  it('keeps the where bindings of the explained statement', () => {
    const state = queryState({ wheres: [{ column: 'a', operator: '=', value: 1, boolean: 'and' }] });

    expect(new PostgresGrammar().compileExplain(state)).toBe('EXPLAIN SELECT * FROM "users" WHERE "a" = ?');
  });
});

describe('A grammar that overrides nothing refuses every dialect feature', () => {
  it('throws clear errors instead of emitting unsupported SQL', () => {
    expect(() => generic().whereFullText('title', 'x').toSql()).toThrow(/does not support fulltext search operations/);
    expect(() => generic().whereJsonContains('data', 1).toSql()).toThrow(/does not support JSON contains operations/);
    expect(() => generic().whereJsonOverlaps('data', [1]).toSql()).toThrow(/does not support JSON overlaps operations/);
    expect(() => generic().whereJsonContainsKey('data->x').toSql()).toThrow(
      /does not support JSON contains key operations/
    );
    expect(() => generic().whereJsonLength('data->x', '>', 1).toSql()).toThrow(
      /does not support JSON length operations/
    );
    expect(() => generic().select('data->x').toSql()).toThrow(/does not support JSON operations/);
    expect(() => generic().whereLike('a', 'x', true).toSql()).toThrow(
      /does not support case sensitive like operations/
    );
    expect(() => generic().forceIndex('x').toSql()).toThrow(/does not support index hints/);
    expect(() => generic().joinLateral('select 1', 'x').toSql()).toThrow(/does not support lateral joins/);
    expect(() => new GenericGrammar().compileExplain(queryState())).toThrow(/does not support query explanations/);
  });

  it('keeps the null-safe comparison on the standard spelling', () => {
    expect(generic().whereNullSafeEquals('a', null).toSql()).toBe(
      'SELECT * FROM "users" WHERE "a" IS NOT DISTINCT FROM ?'
    );
  });

  it('compiles the parts every dialect shares identically', () => {
    expect(generic().whereAny(['a', 'b'], 1).toSql()).toBe('SELECT * FROM "users" WHERE ("a" = ? OR "b" = ?)');
    expect(generic().whereIntegerInRaw('id', [1, 2]).toSql()).toBe('SELECT * FROM "users" WHERE "id" IN (1, 2)');
    expect(generic().whereDate('d', '2026-01-01').toSql()).toBe('SELECT * FROM "users" WHERE DATE("d") = ?');
    expect(generic().inOrderOf('id', [1]).toSql()).toBe(
      'SELECT * FROM "users" ORDER BY CASE WHEN "id" = ? THEN 0 ELSE 1 END'
    );
  });

  it('still locks nothing and unions with plain parentheses', () => {
    expect(generic().lockForUpdate().toSql()).toBe('SELECT * FROM "users"');

    const unioned = generic();

    unioned.union(generic().from('admins'));

    expect(unioned.toSql()).toBe('(SELECT * FROM "users") UNION (SELECT * FROM "admins")');
  });
});

function queryStateShape() {
  return {
    table: 'users',
    columns: ['*'] as (string | ReturnType<typeof raw>)[],
    distinct: false,
    joins: [],
    wheres: [],
    groups: [],
    havings: [],
    orders: [],
  };
}
