/**
 * Blueprint tests
 *
 * The blueprint owns the fluent table definition: which columns and keys are
 * recorded, what the newer helpers register, and how a modification leaves the
 * added-column list. SQL text is asserted in the grammar suites; the compilation
 * suite here only pins that `toSql`/`getState` are deterministic and match what
 * the builder executes.
 */

import { describe, expect, it } from 'vitest';
import { Connection } from '@/Database/Connection';
import { Blueprint } from '@/Database/Migrations/Blueprint';
import { ColumnDefinition } from '@/Database/Migrations/ColumnDefinition';
import { MySqlSchemaGrammar, SqliteSchemaGrammar } from '@/Database/Migrations/Grammars';
import { SchemaBuilder } from '@/Database/Migrations/SchemaBuilder';
import { recordAdapter } from '../Query/support';

function blueprint(table = 'users'): Blueprint {
  return new Blueprint(table);
}

describe('Blueprint primary keys', () => {
  it('marks id(), bigIncrements() and increments() as primary keys', () => {
    const users = blueprint();
    users.id();
    users.bigIncrements('other_id');
    users.increments('plain_id');

    expect(users.columns.map((column) => [column.name, column.type, column.isPrimary, column.isAutoIncrement])).toEqual(
      [
        ['id', 'bigIncrements', true, true],
        ['other_id', 'bigIncrements', true, true],
        ['plain_id', 'increments', true, true],
      ]
    );
  });

  it('records an explicit primary key as a table level index', () => {
    const users = blueprint();
    users.primary(['tenant_id', 'email']);

    expect(users.indexes).toEqual([{ columns: ['tenant_id', 'email'], name: undefined, type: 'primary' }]);
  });
});

describe('Blueprint foreign keys', () => {
  it('creates an unsigned big integer column', () => {
    const posts = blueprint('posts');
    const column = posts.foreignId('user_id');

    expect(column).toBeInstanceOf(ColumnDefinition);
    expect(posts.columns).toEqual([column]);
    expect([column.name, column.type, column.isUnsigned]).toEqual(['user_id', 'bigInteger', true]);
  });

  it('derives the referenced table from the column name', () => {
    const posts = blueprint('posts');
    posts.foreignId('user_id').constrained();

    expect(posts.foreignKeys[0].columns).toEqual(['user_id']);
    expect(posts.foreignKeys[0].referencedTable).toBe('users');
    expect(posts.foreignKeys[0].referencedColumns).toEqual(['id']);
  });

  it('accepts an explicit table and column', () => {
    const posts = blueprint('posts');
    posts.foreignId('writer').constrained('authors', 'slug');

    expect([posts.foreignKeys[0].referencedTable, posts.foreignKeys[0].referencedColumns]).toEqual([
      'authors',
      ['slug'],
    ]);
  });

  it('names the column after a company with a consonant before the y', () => {
    const invoices = blueprint('invoices');
    invoices.foreignId('company_id').constrained();

    expect(invoices.foreignKeys[0].referencedTable).toBe('companies');
  });

  it('forwards the referential actions to the constraint', () => {
    const posts = blueprint('posts');
    posts.foreignId('user_id').constrained().cascadeOnDelete().restrictOnUpdate();

    expect([posts.foreignKeys[0].onDeleteAction, posts.foreignKeys[0].onUpdateAction]).toEqual(['cascade', 'restrict']);
  });

  it('refuses a referential action before the column is constrained', () => {
    const posts = blueprint('posts');

    expect(() => posts.foreignId('user_id').cascadeOnDelete()).toThrow(/before calling constrained/);
  });

  it('takes the table and key from a model class or instance', () => {
    class User {
      getTable() {
        return 'team_members';
      }
      getKeyName() {
        return 'uuid';
      }
      getForeignKey() {
        return 'member_id';
      }
    }

    const posts = blueprint('posts');
    posts.foreignIdFor(User);

    expect(posts.columns[0].name).toBe('member_id');
    expect([posts.foreignKeys[0].referencedTable, posts.foreignKeys[0].referencedColumns]).toEqual([
      'team_members',
      ['uuid'],
    ]);
  });

  it('falls back to the naming conventions for a plain name', () => {
    const posts = blueprint('posts');
    posts.foreignIdFor('AuthorProfile');

    expect(posts.columns[0].name).toBe('author_profile_id');
    expect(posts.foreignKeys[0].referencedTable).toBe('author_profiles');
    expect(posts.foreignKeys[0].referencedColumns).toEqual(['id']);
  });

  it('lets the caller name the column', () => {
    const posts = blueprint('posts');
    posts.foreignIdFor('User', 'owner_id');

    expect(posts.columns[0].name).toBe('owner_id');
    expect(posts.foreignKeys[0].referencedTable).toBe('users');
  });
});

describe('Blueprint morphs and identifiers', () => {
  it('adds the type and id pair', () => {
    const comments = blueprint('comments');
    comments.morphs('commentable');

    expect(comments.columns.map((column) => [column.name, column.type, column.isUnsigned])).toEqual([
      ['commentable_type', 'string', false],
      ['commentable_id', 'bigInteger', true],
    ]);
  });

  it('adds a nullable pair', () => {
    const comments = blueprint('comments');
    comments.nullableMorphs('authorable');

    expect(comments.columns.map((column) => column.isNullable)).toEqual([true, true]);
  });

  it('sizes a ulid column to 26 characters', () => {
    const orders = blueprint('orders');

    expect([orders.ulid('ulid').type, orders.columns[0].length]).toEqual(['ulid', 26]);
  });
});

describe('Blueprint drop and rename commands', () => {
  it('records column drops', () => {
    const users = blueprint();
    users.dropColumn('name');
    users.dropTimestamps();
    users.dropSoftDeletes();

    expect(users.commands).toEqual([
      { type: 'dropColumn', columns: ['name'] },
      { type: 'dropColumn', columns: ['created_at', 'updated_at'] },
      { type: 'dropColumn', columns: ['deleted_at'] },
    ]);
  });

  it('names a dropped key by columns or keeps the given name', () => {
    const users = blueprint();
    users.dropIndex(['email']);
    users.dropIndex('custom_index');
    users.dropUnique(['email']);
    users.dropForeign(['user_id']);
    users.dropPrimary();
    users.renameIndex('custom_index', 'better_index');

    expect(users.commands).toEqual([
      { type: 'dropIndex', columns: ['email'] },
      { type: 'dropIndex', name: 'custom_index' },
      { type: 'dropUnique', columns: ['email'] },
      { type: 'dropForeign', columns: ['user_id'] },
      { type: 'dropPrimary' },
      { type: 'renameIndex', name: 'custom_index', to: 'better_index' },
    ]);
  });

  it('drops one named timestamp column when asked', () => {
    const users = blueprint();
    users.dropTimestamps('published_at');

    expect(users.commands).toEqual([{ type: 'dropColumn', columns: ['published_at'] }]);
  });

  it('records column renames', () => {
    const users = blueprint();
    users.renameColumn('name', 'full_name');

    expect(users.commands).toEqual([{ type: 'renameColumn', from: 'name', to: 'full_name' }]);
  });
});

describe('Blueprint modifiers that describe table objects', () => {
  it('turns ->unique() and ->index() into index definitions', () => {
    const users = blueprint();
    users.string('email').unique();
    users.string('name').index('people_name_index');

    expect(users.indexes).toEqual([
      { columns: ['email'], name: undefined, type: 'unique' },
      { columns: ['name'], name: 'people_name_index', type: 'index' },
    ]);
  });

  it('leaves the definition detached when it has no blueprint', () => {
    const orphan = new ColumnDefinition('legacy', 'string');

    expect(() => orphan.change()).toThrow(/does not belong to a blueprint/);
    expect(() => orphan.unique()).not.toThrow();
  });

  it('moves a changed column out of the added-column list', () => {
    const users = blueprint();
    const column = users.string('name', 100).nullable().change();

    expect(users.columns).toEqual([]);
    expect(users.commands).toEqual([{ type: 'change', definitions: [column] }]);
  });

  it('accepts a list of columns to change', () => {
    const users = blueprint();
    const first = users.string('first_name');
    const last = users.string('last_name');

    first.nullable();
    users.change([first, last]);

    expect(users.columns).toEqual([]);
    expect(users.commands).toEqual([{ type: 'change', definitions: [first, last] }]);
  });
});

describe('Blueprint vector declarations', () => {
  it('records a vector column, sized or bare', () => {
    const posts = blueprint('posts');
    const sized = posts.vector('embedding', 1536);
    posts.vector('open_embedding');

    expect(posts.columns.map((column) => [column.name, column.type, column.dimensions])).toEqual([
      ['embedding', 'vector', 1536],
      ['open_embedding', 'vector', undefined],
    ]);
    expect(sized.getBlueprint()).toBe(posts);
  });

  it('registers a vector index, named or left to the grammar', () => {
    const posts = blueprint('posts');
    posts.vectorIndex('embedding');
    posts.vectorIndex('embedding', 'posts_embedding_hnsw');

    expect(posts.indexes).toEqual([
      { columns: ['embedding'], name: undefined, type: 'vector' },
      { columns: ['embedding'], name: 'posts_embedding_hnsw', type: 'vector' },
    ]);
  });

  it('names a dropped vector index by columns or keeps the given name', () => {
    const posts = blueprint('posts');
    posts.dropVectorIndex(['embedding']);
    posts.dropVectorIndex('custom_vector_index');

    expect(posts.commands).toEqual([
      { type: 'dropVectorIndex', columns: ['embedding'] },
      { type: 'dropVectorIndex', name: 'custom_vector_index' },
    ]);
  });
});

describe('Blueprint key commands', () => {
  it('records fulltext, spatial and raw indexes with the matching kinds', () => {
    const posts = blueprint('posts');
    posts.fullText('body');
    posts.spatialIndex(['point']);
    posts.rawIndex('lower(email)', 'posts_email_lower');

    expect(posts.indexes.map((index) => [index.type, index.name])).toEqual([
      ['fulltext', undefined],
      ['spatial', undefined],
      ['index', 'posts_email_lower'],
    ]);
    expect(posts.indexes[0].columns).toEqual(['body']);
    expect((posts.indexes[2].columns[0] as any).getValue()).toBe('lower(email)');
  });

  it('refuses a raw index without a name', () => {
    const posts = blueprint('posts');

    expect(() => posts.rawIndex('lower(email)', undefined as any)).toThrow(/without naming it/);
  });

  it('records the drops for the new key kinds', () => {
    const posts = blueprint('posts');
    posts.dropFullText(['body']);
    posts.dropSpatialIndex('posts_point_idx');

    expect(posts.commands).toEqual([
      { type: 'dropFullText', columns: ['body'] },
      { type: 'dropSpatialIndex', name: 'posts_point_idx' },
    ]);
  });

  it('drops a constrained foreign id as a constraint drop followed by a column drop', () => {
    const posts = blueprint('posts');
    posts.dropConstrainedForeignId('user_id');

    expect(posts.commands).toEqual([
      { type: 'dropForeign', columns: ['user_id'] },
      { type: 'dropColumn', columns: ['user_id'] },
    ]);
  });
});

describe('Blueprint column types', () => {
  it('records the width, network and spatial columns with their parameters', () => {
    const row = blueprint('row');
    row.char('code', 8);
    row.ipAddress();
    row.macAddress();
    row.set('flags', ['a', 'b']);
    row.year('made');
    row.geometry('point', 'point', 4326);
    row.geography('area');
    row.rawColumn('score', 'DECIMAL(5, 2)');
    row.computed('size', 'width * height');

    expect(row.columns.map((column) => [column.name, column.type])).toEqual([
      ['code', 'char'],
      ['ip_address', 'ipAddress'],
      ['mac_address', 'macAddress'],
      ['flags', 'set'],
      ['made', 'year'],
      ['point', 'geometry'],
      ['area', 'geography'],
      ['score', 'raw'],
      ['size', 'computed'],
    ]);

    expect([row.columns[0].length, row.columns[5].subtype, row.columns[5].srid, row.columns[7].definition]).toEqual([
      8,
      'point',
      4326,
      'DECIMAL(5, 2)',
    ]);
    expect(row.columns[8].expression).toBe('width * height');
  });

  it('makes the small increments unsigned counters keyed to the table', () => {
    const row = blueprint('row');
    row.tinyIncrements('tiny_id');
    row.smallIncrements('small_id');
    row.mediumIncrements('medium_id');

    expect(
      row.columns.map((column) => [column.type, column.isUnsigned, column.isAutoIncrement, column.isPrimary])
    ).toEqual([
      ['tinyInteger', true, true, true],
      ['smallInteger', true, true, true],
      ['mediumInteger', true, true, true],
    ]);
  });

  it('adds the timezone-carrying temporal family', () => {
    const events = blueprint('events');
    events.timestampTz('stamp', 6);
    events.timeTz('clock');
    events.dateTimeTz('moment');
    events.timestampsTz();
    events.nullableTimestampsTz();

    expect(events.columns.map((column) => [column.name, column.type, column.precision, column.isNullable])).toEqual([
      ['stamp', 'timestampTz', 6, false],
      ['clock', 'timeTz', undefined, false],
      ['moment', 'dateTimeTz', undefined, false],
      ['created_at', 'timestampTz', undefined, true],
      ['updated_at', 'timestampTz', undefined, true],
      ['created_at', 'timestampTz', undefined, true],
      ['updated_at', 'timestampTz', undefined, true],
    ]);
  });

  it('adds soft deletes as a datetime when asked', () => {
    const posts = blueprint('posts');
    posts.softDeletesDatetime();
    posts.softDeletesTz('archived_at');

    expect(posts.columns.map((column) => [column.name, column.type, column.isNullable])).toEqual([
      ['deleted_at', 'datetime', true],
      ['archived_at', 'timestampTz', true],
    ]);
  });
});

describe('Blueprint foreign keys for identifier columns', () => {
  it('creates a foreignUuid column referencing the parent key', () => {
    const posts = blueprint('posts');
    posts.foreignUuid('author_uuid').constrained('users', 'id');

    expect([posts.columns[0].name, posts.columns[0].type, posts.columns[0].isUnsigned]).toEqual([
      'author_uuid',
      'uuid',
      false,
    ]);
    expect(posts.foreignKeys[0].referencedColumns).toEqual(['id']);
  });

  it('creates a fixed-width foreignUlid column', () => {
    const posts = blueprint('posts');
    posts.foreignUlid('token_id');

    expect([posts.columns[0].type, posts.columns[0].length, posts.columns[0].isUnsigned]).toEqual(['char', 26, false]);
  });

  it('creates foreignUlidFor and foreignUuidFor referencing the model key', () => {
    class Token {
      getTable() {
        return 'api_tokens';
      }
      getKeyName() {
        return 'token_id';
      }
      getForeignKey() {
        return 'token_id';
      }
    }

    const grants = blueprint('grants');
    grants.foreignUlidFor(Token);

    expect(grants.columns[0].name).toBe('token_id');
    expect(grants.foreignKeys[0].referencedTable).toBe('api_tokens');
    expect(grants.foreignKeys[0].referencedColumns).toEqual(['token_id']);
    expect(grants.columns[0].type).toBe('char');
  });

  it('drops the constrained foreign key of a model reference', () => {
    class Owner {
      getForeignKey() {
        return 'owner_id';
      }
    }

    const posts = blueprint('posts');
    posts.dropConstrainedForeignIdFor(Owner);

    expect(posts.commands).toEqual([
      { type: 'dropForeign', columns: ['owner_id'] },
      { type: 'dropColumn', columns: ['owner_id'] },
    ]);
  });
});

describe('Blueprint morph variants', () => {
  it('adds uuid and ulid morphs with their index', () => {
    const comments = blueprint('comments');
    comments.uuidMorphs('subject');
    comments.ulidMorphs('actor');
    comments.nullableUuidMorphs('optional_subject');

    expect(comments.columns.map((column) => [column.name, column.type, column.isNullable])).toEqual([
      ['subject_type', 'string', false],
      ['subject_id', 'uuid', false],
      ['actor_type', 'string', false],
      ['actor_id', 'ulid', false],
      ['optional_subject_type', 'string', true],
      ['optional_subject_id', 'uuid', true],
    ]);

    expect(comments.indexes.map((index) => index.columns)).toEqual([
      ['subject_type', 'subject_id'],
      ['actor_type', 'actor_id'],
      ['optional_subject_type', 'optional_subject_id'],
    ]);
  });

  it('routes the default morphs through the numeric variant', () => {
    const comments = blueprint('comments');
    comments.morphs('commentable');
    comments.nullableMorphs('authorable');
    comments.numericMorphs('owner');
    comments.nullableNumericMorphs('optional_owner');

    expect(comments.columns.map((column) => [column.name, column.type, column.isUnsigned, column.isNullable])).toEqual([
      ['commentable_type', 'string', false, false],
      ['commentable_id', 'bigInteger', true, false],
      ['authorable_type', 'string', false, true],
      ['authorable_id', 'bigInteger', true, true],
      ['owner_type', 'string', false, false],
      ['owner_id', 'bigInteger', true, false],
      ['optional_owner_type', 'string', false, true],
      ['optional_owner_id', 'bigInteger', true, true],
    ]);
  });

  it('drops the pair and its index together', () => {
    const comments = blueprint('comments');
    comments.morphs('commentable');
    comments.dropMorphs('commentable');

    expect(comments.commands).toEqual([
      { type: 'dropIndex', columns: ['commentable_type', 'commentable_id'] },
      { type: 'dropColumn', columns: ['commentable_type', 'commentable_id'] },
    ]);
  });

  it('places the pair after a named column when asked', () => {
    const comments = blueprint('comments');
    comments.numericMorphs('owner', undefined, 'title');

    expect(comments.columns.map((column) => column.afterColumn)).toEqual(['title', 'owner_type']);
  });
});

describe('Blueprint column modifiers', () => {
  it('stores charset, collation and comments on the definition', () => {
    const posts = blueprint('posts');
    const column = posts
      .string('slug')
      .charset('utf8mb4')
      .collation('utf8mb4_bin')
      .comment('url key')
      .invisible()
      .generatedAs('START 100', true)
      .storedAs('concat(id, name)')
      .virtualAs('lower(name)');

    expect([
      column.charsetValue,
      column.collationValue,
      column.commentText,
      column.isInvisible,
      column.generatedIdentity,
      column.isAlways,
      column.storedExpr,
      column.virtualExpr,
    ]).toEqual(['utf8mb4', 'utf8mb4_bin', 'url key', true, 'START 100', true, 'concat(id, name)', 'lower(name)']);
  });

  it('registers fulltext and spatial indexes from the column', () => {
    const posts = blueprint('posts');
    posts.text('body').fullText();
    posts.geometry('point').spatialIndex('points_geo');

    expect(posts.indexes).toEqual([
      { columns: ['body'], name: undefined, type: 'fulltext' },
      { columns: ['point'], name: 'points_geo', type: 'spatial' },
    ]);
  });
});

describe('Blueprint table operations', () => {
  it('records create, rename and drop commands on the table', () => {
    const users = blueprint('users');
    users.rename('accounts');
    users.drop();
    users.dropIfExists();

    expect(users.commands).toEqual([
      { type: 'renameTable', to: 'accounts' },
      { type: 'dropTable' },
      { type: 'dropIfExistsTable' },
    ]);
  });

  it('stores temporary, charset, collation and engine flags', () => {
    const users = blueprint('users');
    users.temporary();
    users.charset('utf8mb4');
    users.collation('utf8mb4_bin');
    users.engine('InnoDB');

    expect([users.isTemporary, users.tableCharset, users.tableCollation, users.tableEngine]).toEqual([
      true,
      'utf8mb4',
      'utf8mb4_bin',
      'InnoDB',
    ]);
  });
});

describe('Blueprint introspection', () => {
  it('reports columns, commands and the configured prefix', () => {
    const users = new Blueprint('users', 'app_');
    users.string('email');
    users.dropColumn('legacy');

    expect(users.getColumns().map((column) => column.name)).toEqual(['email']);
    expect(users.getAddedColumns().length).toBe(1);
    expect(users.getCommands()).toEqual([{ type: 'dropColumn', columns: ['legacy'] }]);
    expect(users.getPrefix()).toBe('app_');
  });

  it('exposes a state that reflects exactly what the blueprint will compile', () => {
    const posts = new Blueprint('posts', 'blog_');
    posts.id();
    posts.foreignId('user_id').constrained().cascadeOnDelete();
    posts.string('title').index();
    posts.dropColumn('legacy');

    const state = posts.getState();

    expect(state).toMatchObject({
      table: 'posts',
      prefix: 'blog_',
      creating: false,
      temporary: false,
    });
    expect(state.columns.map((column) => column.name)).toEqual(['id', 'user_id', 'title']);
    expect(state.foreignKeys.map((key) => key.columns)).toEqual([['user_id']]);
    expect(state.commands.map((command) => command.type)).toEqual(['dropColumn']);
  });

  it('keeps the state stable across mutations of the blueprint', () => {
    const posts = blueprint('posts');
    posts.string('title');

    const snapshot = posts.getState();
    posts.integer('votes');
    posts.dropColumn('title');

    expect(snapshot.columns.map((column) => column.name)).toEqual(['title']);
    expect(snapshot.commands).toEqual([]);
  });
});

describe('Blueprint after ordering', () => {
  it('places every column of the block after the anchor, in declaration order', () => {
    const users = blueprint();
    users.string('anchor');
    users.after('anchor', (table) => {
      table.string('first_name');
      table.string('last_name');
      table.integer('age');
    });

    expect(users.columns.map((column) => [column.name, column.afterColumn])).toEqual([
      ['anchor', undefined],
      ['first_name', 'anchor'],
      ['last_name', 'first_name'],
      ['age', 'last_name'],
    ]);
  });

  it('leaves columns outside the block untouched', () => {
    const users = blueprint();
    users.string('before');
    users.after('before', (table) => table.string('inside'));
    users.string('after');

    expect(users.columns.map((column) => column.afterColumn)).toEqual([undefined, 'before', undefined]);
  });

  it('restores the previous anchor when the block finishes', () => {
    const users = blueprint();
    users.after('one', (table) => {
      table.string('two');
      table.after('alpha', (inner) => {
        inner.string('three');
      });
      table.string('four');
    });

    expect(users.columns.map((column) => [column.name, column.afterColumn])).toEqual([
      ['two', 'one'],
      ['three', 'alpha'],
      ['four', 'two'],
    ]);
  });
});

describe('Blueprint compilation', () => {
  it('toSql is deterministic across grammars and repeated calls', () => {
    const make = () => {
      const posts = new Blueprint('posts', 'app_');
      posts.isCreate = true;
      posts.id();
      posts.string('title').comment('headline');
      posts.text('body');
      posts.foreignId('user_id').constrained().cascadeOnDelete();
      posts.index(['title', 'body']);
      posts.unique('title');
      return posts;
    };

    const mysql = new MySqlSchemaGrammar();
    const sqlite = new SqliteSchemaGrammar();

    const first = make();
    const second = make();

    expect(first.toSql(mysql)).toEqual(second.toSql(mysql));
    expect(first.toSql(sqlite)).toEqual(second.toSql(sqlite));

    expect(() => {
      for (let index = 0; index < 5; index++) {
        first.toSql(mysql);
        first.toSql(sqlite);
      }
    }).not.toThrow();
  });

  it('toSql follows create or alter based on the isCreate flag', () => {
    const grammar = new SqliteSchemaGrammar();

    const posts = new Blueprint('posts');
    posts.string('title');

    expect(posts.toSql(grammar)).toEqual(['ALTER TABLE "posts" ADD COLUMN "title" VARCHAR(255) NOT NULL']);

    posts.isCreate = true;

    expect(posts.toSql(grammar)).toEqual(['CREATE TABLE "posts" ("title" VARCHAR(255) NOT NULL)']);
  });

  it('build runs exactly the statements toSql returns', async () => {
    const grammar = new SqliteSchemaGrammar();

    const executed: string[] = [];
    const connection = {
      query: async (sql: string) => {
        executed.push(sql);
      },
      select: async () => [],
    };

    const posts = new Blueprint('posts');
    posts.isCreate = true;
    posts.id();
    posts.string('email').unique();
    posts.index('email', 'custom_email_index');

    const expected = posts.toSql(grammar);
    await posts.build(grammar, connection);

    expect(executed).toEqual(expected);
    expect(executed).toEqual([
      'CREATE TABLE "posts" ("id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "email" VARCHAR(255) NOT NULL)',
      'CREATE UNIQUE INDEX "posts_email_unique" ON "posts" ("email")',
      'CREATE INDEX "custom_email_index" ON "posts" ("email")',
    ]);
  });

  it('toSql matches the statements the schema builder executes', async () => {
    const { adapter, queries } = recordAdapter();
    const schema = new SchemaBuilder(new Connection(adapter, { driver: 'mysql', database: 'db' }));

    let compiled: string[] = [];
    await schema.create('posts', (table) => {
      table.id();
      table.string('title');
      table.index('title');
      compiled = table.toSql(schema.getGrammar());
    });

    expect(queries.map((query) => query.sql)).toEqual(compiled);
  });
});
