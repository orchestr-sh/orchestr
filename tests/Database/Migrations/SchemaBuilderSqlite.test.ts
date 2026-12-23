/**
 * Schema builder against a real SQLite database
 *
 * The grammar tests pin the compiled text for every dialect; this suite runs
 * the compiled statements through better-sqlite3, which is what proves the
 * primary keys, inline foreign keys, quoted defaults and `PRAGMA table_info`
 * column listing actually work on a driver.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { Connection } from '@/Database/Connection';
import { SchemaBuilder } from '@/Database/Migrations/SchemaBuilder';
import { raw } from '@/Database/Query/Expression';
import { WITH_BETTER_SQLITE } from '../support';

describe.skipIf(!WITH_BETTER_SQLITE)('SchemaBuilder (better-sqlite3)', () => {
  let adapter: DrizzleAdapter;
  let connection: Connection;
  let schema: SchemaBuilder;

  beforeEach(async () => {
    adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
    await adapter.connect();

    connection = new Connection(adapter, { driver: 'better-sqlite3', database: ':memory:' });
    schema = new SchemaBuilder(connection);
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  const columnInfo = (table: string) => connection.select(`PRAGMA table_info("${table}")`);

  it('creates an id() column that is the primary key', async () => {
    await schema.create('users', (table) => {
      table.id();
      table.string('name');
    });

    // An insert without a key gets one assigned, which only happens for a real
    // rowid alias primary key.
    await connection.table('users').insert({ name: 'Ada' });
    await connection.table('users').insert({ name: 'Grace' });

    const rows = await connection.table('users').orderBy('id', 'asc').get();
    expect(rows.map((row) => row.id)).toEqual([1, 2]);

    const [{ pk }] = (await columnInfo('users')).filter((column) => column.name === 'id');
    expect(pk).toBe(1);
  });

  it('creates increments() and bigIncrements() as primary keys too', async () => {
    await schema.create('posts', (table) => {
      table.increments('post_id');
    });

    await schema.create('logs', (table) => {
      table.bigIncrements('log_id');
    });

    await connection.table('posts').insert({ post_id: null });
    await connection.table('logs').insert({ log_id: null });

    expect(await connection.table('posts').max('post_id')).toBe(1);
    expect(await connection.table('logs').max('log_id')).toBe(1);
  });

  it('makes a non-incrementing primary key work', async () => {
    await schema.create('cache', (table) => {
      table.string('key', 255).primary();
      table.text('value');
    });

    await connection.table('cache').insert({ key: 'a', value: 'first' });

    // The key is unique, because it is the primary key.
    await expect(connection.table('cache').insert({ key: 'a', value: 'second' })).rejects.toThrow(/UNIQUE/);
  });

  it('answers hasColumn about the requested column, not any column', async () => {
    await schema.create('users', (table) => {
      table.id();
      table.string('email');
    });

    await expect(schema.hasTable('users')).resolves.toBe(true);
    await expect(schema.hasTable('missing')).resolves.toBe(false);
    await expect(schema.hasColumn('users', 'email')).resolves.toBe(true);
    await expect(schema.hasColumn('users', 'missing')).resolves.toBe(false);
    await expect(schema.hasColumn('users', 'id')).resolves.toBe(true);
  });

  it('stores a string default containing a quote and hands it back', async () => {
    await schema.create('products', (table) => {
      table.id();
      table.string('nickname').default("O'Brien");
      table.string('plain').default('ready');
    });

    await connection.table('products').insert({ id: null });

    const [row] = await connection.table('products').get();
    expect(row.nickname).toBe("O'Brien");
    expect(row.plain).toBe('ready');
  });

  it('accepts a wrapped expression as raw default SQL', async () => {
    await schema.create('events', (table) => {
      table.id();
      table.string('kind').default(raw("'click'"));
    });

    await connection.table('events').insert({ id: null });

    const [row] = await connection.table('events').get();
    expect(row.kind).toBe('click');
  });

  it('refuses a default that cannot be a literal', async () => {
    await expect(
      schema.create('events', (table) => {
        table.json('payload').default({ not: 'a literal' });
      })
    ).rejects.toThrow(/column default value/);

    await expect(schema.hasTable('events')).resolves.toBe(false);
  });

  it('creates a constrained foreign key inline and enforces it', async () => {
    await schema.create('users', (table) => {
      table.id();
    });

    await schema.create('posts', (table) => {
      table.id();
      table.foreignId('user_id').constrained().cascadeOnDelete();
    });

    const [{ sql }] = await connection.select('SELECT "sql" FROM "sqlite_master" WHERE "type" = ? AND "name" = ?', [
      'table',
      'posts',
    ]);
    expect(sql).toContain('FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE');

    await connection.query('PRAGMA foreign_keys = ON');
    await connection.table('users').insert({ id: 1 });
    await connection.table('posts').insert({ user_id: 1 });

    await expect(connection.table('posts').insert({ user_id: 99 })).rejects.toThrow(/FOREIGN KEY/);

    // Deleting the user takes their post with it.
    await connection.table('users').where('id', '=', 1).delete();
    expect(await connection.table('posts').count()).toBe(0);
  });

  it('declares the columns of a polymorphic relation', async () => {
    await schema.create('comments', (table) => {
      table.id();
      table.morphs('commentable');
      table.nullableMorphs('authorable');
    });

    const columns = await columnInfo('comments');
    expect(columns.map((column) => column.name)).toEqual([
      'id',
      'commentable_type',
      'commentable_id',
      'authorable_type',
      'authorable_id',
    ]);

    const notNull = Object.fromEntries(columns.map((column) => [column.name, column.notnull]));
    expect(notNull.commentable_type).toBe(1);
    expect(notNull.commentable_id).toBe(1);
    expect(notNull.authorable_type).toBe(0);
    expect(notNull.authorable_id).toBe(0);

    await connection.table('comments').insert({ commentable_type: 'posts', commentable_id: 1 });
    expect(await connection.table('comments').count()).toBe(1);
  });

  it('stores a ulid column as fixed width text', async () => {
    await schema.create('orders', (table) => {
      table.ulid('ulid').primary();
      table.string('reference');
    });

    await connection.table('orders').insert({ ulid: '01ARZ3NDEKTSV4RRFFQ69G5FAV', reference: 'x' });

    await expect(
      connection.table('orders').insert({ ulid: '01ARZ3NDEKTSV4RRFFQ69G5FAV', reference: 'y' })
    ).rejects.toThrow(/UNIQUE/);
  });

  it('adds, renames and drops columns through table()', async () => {
    await schema.create('users', (table) => {
      table.id();
      table.string('name');
      table.string('tmp');
      table.timestamps();
      table.softDeletes();
    });

    await schema.table('users', (table) => {
      table.integer('votes').default(0);
      table.renameColumn('name', 'full_name');
      table.dropColumn('tmp');
    });

    const columns = await columnInfo('users');
    expect(columns.map((column) => column.name)).toEqual([
      'id',
      'full_name',
      'created_at',
      'updated_at',
      'deleted_at',
      'votes',
    ]);

    await connection.table('users').insert({ full_name: 'Ada' });
    expect((await connection.table('users').get())[0].votes).toBe(0);

    await schema.table('users', (table) => {
      table.dropTimestamps();
      table.dropSoftDeletes();
    });

    expect((await columnInfo('users')).map((column) => column.name)).toEqual(['id', 'full_name', 'votes']);
    await expect(schema.hasColumn('users', 'created_at')).resolves.toBe(false);
    await expect(schema.hasColumn('users', 'deleted_at')).resolves.toBe(false);
  });

  it('creates and drops indexes by name and by columns', async () => {
    await schema.create('users', (table) => {
      table.id();
      table.string('email');
      table.string('name');
      table.index('name');
      table.unique('email');
    });

    const indexNames = async () =>
      (await connection.select('PRAGMA index_list("users")')).map((row) => row.name).sort();

    expect(await indexNames()).toEqual(['users_email_unique', 'users_name_index']);

    await schema.table('users', (table) => {
      table.dropIndex('users_name_index');
      table.dropUnique(['email']);
    });

    expect(await indexNames()).toEqual([]);
  });

  it('renames a table and drops it when asked', async () => {
    await schema.create('users', (table) => {
      table.id();
    });

    await schema.rename('users', 'accounts');
    await expect(schema.hasTable('users')).resolves.toBe(false);
    await expect(schema.hasTable('accounts')).resolves.toBe(true);

    await schema.drop('accounts');
    await expect(schema.hasTable('accounts')).resolves.toBe(false);

    // dropIfExists tolerates a table that is already gone.
    await expect(schema.dropIfExists('accounts')).resolves.toBeUndefined();
  });

  it('says so when SQLite cannot express a command', async () => {
    await schema.create('users', (table) => {
      table.id();
    });

    await schema.create('posts', (table) => {
      table.id();
      table.foreignId('user_id').constrained();
    });

    await expect(schema.table('posts', (table) => table.dropForeign('posts_user_id_foreign'))).rejects.toThrow(
      /does not support dropping foreign key constraints/
    );

    await expect(schema.table('posts', (table) => table.dropPrimary())).rejects.toThrow(
      /does not support dropping primary keys/
    );

    await expect(schema.table('posts', (table) => table.string('title').change())).rejects.toThrow(
      /does not support modifying table columns/
    );
  });

  it('drops every table with foreign key constraints switched off', async () => {
    await schema.create('users', (table) => {
      table.id();
    });

    await schema.create('posts', (table) => {
      table.id();
      table.foreignId('user_id').constrained();
    });

    const statements: string[] = [];
    const spy = vi.spyOn(connection, 'query').mockImplementation(async (sql: string) => {
      statements.push(sql);

      return adapter.query(sql);
    });

    await schema.withoutForeignKeyConstraints(async () => {
      for (const table of ['posts', 'users']) {
        await schema.dropIfExists(table);
      }
    });

    expect(statements).toEqual([
      'PRAGMA foreign_keys = OFF',
      'DROP TABLE IF EXISTS "posts"',
      'DROP TABLE IF EXISTS "users"',
      'PRAGMA foreign_keys = ON',
    ]);

    spy.mockRestore();

    await expect(schema.hasTable('users')).resolves.toBe(false);
  });

  it('restores constraints when the callback fails', async () => {
    const statements: string[] = [];
    const spy = vi.spyOn(connection, 'query').mockImplementation(async (sql: string) => {
      statements.push(sql);

      return adapter.query(sql);
    });

    await expect(
      schema.withoutForeignKeyConstraints(async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(statements).toEqual(['PRAGMA foreign_keys = OFF', 'PRAGMA foreign_keys = ON']);

    spy.mockRestore();
  });

  it('creates the everyday column surface and reads the generated columns back', async () => {
    await schema.create('everything', (table) => {
      table.id();
      table.char('code', 8);
      table.tinyText('note');
      table.mediumInteger('mid');
      table.unsignedSmallInteger('small_unsigned');
      table.unsignedTinyInteger('tiny_unsigned');
      table.year('made');
      table.ipAddress('visitor');
      table.macAddress('device');
      table.timestampTz('stamp_tz').nullable();
      table.timeTz('at_time_tz').nullable();
      table.dateTimeTz('closed_at').nullable();
      table.geography('area');
      table.rawColumn('score', 'DECIMAL(5, 2) DEFAULT 0');
      table.string('tag', 32).collation('RTRIM');
      table.integer('base');
      table.integer('doubled').storedAs('"base" * 2');
      table.string('upper_tag').virtualAs('UPPER("tag")');
    });

    await connection.table('everything').insert({
      code: 'AB',
      note: 'n',
      mid: 1,
      small_unsigned: 2,
      tiny_unsigned: 3,
      made: 2026,
      visitor: '::1',
      device: 'AA:BB:CC:DD:EE:FF',
      area: 'x',
      base: 21,
      tag: 'hi',
    });

    const [row] = await connection.table('everything').get();
    expect(row.doubled).toBe(42);
    expect(row.upper_tag).toBe('HI');
    expect(row.score).toBe(0);

    const columns = await connection.select('PRAGMA table_xinfo("everything")');
    expect(columns.map((column) => column.name)).toEqual([
      'id',
      'code',
      'note',
      'mid',
      'small_unsigned',
      'tiny_unsigned',
      'made',
      'visitor',
      'device',
      'stamp_tz',
      'at_time_tz',
      'closed_at',
      'area',
      'score',
      'tag',
      'base',
      'doubled',
      'upper_tag',
    ]);

    await expect(schema.hasColumn('everything', 'stamp_tz')).resolves.toBe(true);
  });

  it('refuses columns and keys SQLite has no representation for', async () => {
    await expect(schema.create('row', (table) => table.set('flags', ['a', 'b']))).rejects.toThrow(
      /does not support the column type \[set\]/
    );
    await expect(schema.create('row', (table) => table.computed('size', '1 + 1'))).rejects.toThrow(
      /requires a type, see the virtualAs \/ storedAs modifiers/
    );
    await expect(
      schema.create('posts', (table) => {
        table.text('body');
        table.fullText('body');
      })
    ).rejects.toThrow(/does not support fulltext indexes/);
    await expect(
      schema.create('posts', (table) => {
        table.geometry('point');
        table.spatialIndex('point');
      })
    ).rejects.toThrow(/does not support spatial indexes/);

    await expect(schema.hasTable('row')).resolves.toBe(false);
    await expect(schema.hasTable('posts')).resolves.toBe(false);
  });

  it('creates a temporary table, uses it and drops it again', async () => {
    await schema.create('scratch', (table) => {
      table.id();
      table.string('value');
      table.temporary();
    });

    await connection.table('scratch').insert({ value: 'working' });
    expect(await schema.hasColumn('scratch', 'value')).toBe(true);

    await schema.drop('scratch');
    await expect(schema.hasTable('scratch')).resolves.toBe(false);
  });

  it('creates an index over a raw expression and drops it by name', async () => {
    await schema.create('users', (table) => {
      table.id();
      table.string('email');
      table.rawIndex('LOWER("email")', 'users_email_lower_index');
    });

    const indexNames = async () => (await connection.select('PRAGMA index_list("users")')).map((row) => row.name);

    expect(await indexNames()).toEqual(['users_email_lower_index']);

    await schema.table('users', (table) => {
      table.dropIndex('users_email_lower_index');
    });

    expect(await indexNames()).toEqual([]);
  });

  it('declares identifier keys and morph variants that store and index', async () => {
    await schema.create('documents', (table) => {
      table.uuid('id').primary();
    });

    await schema.create('authors', (table) => {
      table.ulid('ulid').primary();
    });

    await schema.create('drafts', (table) => {
      table.ulid('ulid').primary();
      table.foreignUuid('document_id').constrained('documents', 'id').cascadeOnDelete();
      table.foreignUlid('author_id').nullable().constrained('authors', 'ulid');
      table.uuidMorphs('subject');
    });

    expect((await columnInfo('drafts')).map((column) => column.name)).toEqual([
      'ulid',
      'document_id',
      'author_id',
      'subject_type',
      'subject_id',
    ]);

    const indexNames = (await connection.select('PRAGMA index_list("drafts")')).map((row) => row.name);
    expect(indexNames).toContain('drafts_subject_type_subject_id_index');

    // The pair stores, and the constrained identifier keys enforce their parents.
    await connection.query('PRAGMA foreign_keys = ON');

    const uuid = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
    const ulid = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

    await connection.table('documents').insert({ id: uuid });
    await connection.table('authors').insert({ ulid });
    await connection.table('drafts').insert({
      ulid,
      document_id: uuid,
      author_id: ulid,
      subject_type: 'documents',
      subject_id: uuid,
    });

    expect(await connection.table('drafts').count()).toBe(1);

    await expect(
      connection.table('drafts').insert({
        ulid: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
        document_id: '3f2504e0-4f89-11d3-9a0c-000000000000',
        author_id: null,
        subject_type: 'documents',
        subject_id: uuid,
      })
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it('drops the columns the identity helpers leave behind', async () => {
    await schema.create('comments', (table) => {
      table.id();
      table.morphs('commentable');
      table.rememberToken();
      table.timestampsTz();
      table.softDeletesTz();
    });

    await schema.table('comments', (table) => {
      table.dropMorphs('commentable');
      table.dropRememberToken();
      table.dropTimestampsTz();
      table.dropSoftDeletesTz();
    });

    expect((await columnInfo('comments')).map((column) => column.name)).toEqual(['id']);

    const indexNames = await connection.select('PRAGMA index_list("comments")');
    expect(indexNames.filter((row) => row.name === 'comments_commentable_type_commentable_id_index')).toEqual([]);
  });

  it('runs the blueprint exactly as toSql compiles it', async () => {
    const statements: string[] = [];
    const spy = vi.spyOn(connection, 'query').mockImplementation(async (sql: string) => {
      statements.push(sql);

      return adapter.query(sql);
    });

    try {
      await schema.create('reports', (table) => {
        table.id();
        table.string('title');
        table.index('title');
        expect(table.toSql(schema.getGrammar())).toEqual([
          'CREATE TABLE "reports" ("id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "title" VARCHAR(255) NOT NULL)',
          'CREATE INDEX "reports_title_index" ON "reports" ("title")',
        ]);
      });
    } finally {
      spy.mockRestore();
    }

    expect(statements).toEqual([
      'CREATE TABLE "reports" ("id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "title" VARCHAR(255) NOT NULL)',
      'CREATE INDEX "reports_title_index" ON "reports" ("title")',
    ]);
  });
});
