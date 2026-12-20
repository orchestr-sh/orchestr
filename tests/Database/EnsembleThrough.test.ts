/**
 * Through-relationship SQL tests
 *
 * The through relations join the intermediate table onto every shape of their
 * query, so the statements here pin exactly that: which columns qualify which
 * table, where the parent's key is bound, and how eager loads, existence
 * sub-selects and aggregates each reuse the one join. The SQLite suite proves
 * the same queries behave against a real database.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { GlobalScopeRegistry } from '@/Database/Ensemble/GlobalScopeRegistry';
import { HasManyThrough } from '@/Database/Ensemble/Relations/HasManyThrough';
import { HasOneThrough } from '@/Database/Ensemble/Relations/HasOneThrough';
import { recordAdapter, type ExecutedQuery } from './Query/support';

// ---------------------------------------------------------------------------
// Recording helpers
// ---------------------------------------------------------------------------

function useRecorder(): ExecutedQuery[] {
  const { adapter, queries } = recordAdapter();

  const manager = new DatabaseManager({
    default: 'test',
    connections: {
      test: { adapter: 'recording', driver: 'sqlite', database: ':memory:' },
    },
  });
  manager.registerAdapter('recording', () => adapter);
  Ensemble.setConnectionResolver(manager);

  return queries;
}

/**
 * A recorder whose SELECT statements consume queued row sets in call order, so
 * a parent query and its relation loads can return different fixtures.
 */
function useSelectQueue(queues: any[][]): ExecutedQuery[] {
  const { adapter, queries } = recordAdapter();
  const remaining = [...queues];

  vi.mocked(adapter.select).mockImplementation(async (sql: string, bindings: any[] = []) => {
    queries.push({ method: 'select', sql, bindings });
    return remaining.shift() ?? [];
  });

  const manager = new DatabaseManager({
    default: 'test',
    connections: {
      test: { adapter: 'recording', driver: 'sqlite', database: ':memory:' },
    },
  });
  manager.registerAdapter('recording', () => adapter);
  Ensemble.setConnectionResolver(manager);

  return queries;
}

// ---------------------------------------------------------------------------
// Test models
// ---------------------------------------------------------------------------

class Country extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'countries';
  }

  posts() {
    return this.hasManyThrough(Post, User);
  }

  topPost() {
    return this.hasOneThrough(Post, User);
  }

  contributedPosts() {
    return this.hasManyThrough(Post, User, 'country_ref', 'author_id', 'code', 'ref_id');
  }
}

class User extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['name', 'country_id'];

  getTable(): string {
    return 'users';
  }

  posts() {
    return this.hasMany(Post, 'user_id');
  }
}

class Post extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['user_id', 'title', 'views'];

  getTable(): string {
    return 'posts';
  }

  comments() {
    return this.hasMany(Comment, 'post_id');
  }
}

class Comment extends Ensemble {
  static fillable: string[] = ['post_id', 'approved'];

  getTable(): string {
    return 'comments';
  }
}

class Role extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'roles';
  }
}

class Staff extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'staff';
  }

  roles() {
    return this.belongsToMany(Role, 'role_staff', 'staff_id', 'role_id');
  }
}

/** A persisted, non-trashed country built without touching the database */
function persistedCountry(id: number): Country {
  const country = new Country({ id, name: 'Wales' }, true);
  country.exists = true;
  return country;
}

// ---------------------------------------------------------------------------
// Direct reads
// ---------------------------------------------------------------------------

describe('Through relationship queries', () => {
  beforeEach(() => {
    useRecorder();
  });

  afterEach(() => {
    GlobalScopeRegistry.remove(Post, 'popular');
  });

  it('joins the through table and binds the parent key for a direct read', async () => {
    const queries = useRecorder();
    await persistedCountry(1).posts().getResults();

    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toBe(
      'SELECT "posts".*, "users"."country_id" as "laravel_through_key" FROM "posts" ' +
        'INNER JOIN "users" ON "users"."id" = "posts"."user_id" ' +
        'WHERE "users"."deleted_at" IS NULL AND "users"."country_id" = ? AND "posts"."deleted_at" IS NULL'
    );
    expect(queries[0].bindings).toEqual([1]);
  });

  it('selects at most one model for a has-one-through read', async () => {
    const queries = useSelectQueue([[{ id: 5, title: 'First' }]]);

    const post = await persistedCountry(1).topPost().getResults();

    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('LIMIT 1');
    expect(post!.getAttribute('title')).toBe('First');
  });

  it('runs no query for a parent without its local key', async () => {
    const queries = useRecorder();

    expect(await new Country({ name: 'Atlantica' }).posts().getResults()).toEqual([]);
    expect(await new Country({ name: 'Atlantica' }).topPost().getResults()).toBeNull();
    expect(queries).toHaveLength(0);
  });

  it('qualifies the join and the filter with custom keys', async () => {
    const queries = useRecorder();
    const country = new Country({ id: 1, code: 'GB' }, true);
    country.exists = true;
    await country.contributedPosts().getResults();

    expect(queries[0].sql).toBe(
      'SELECT "posts".*, "users"."country_ref" as "laravel_through_key" FROM "posts" ' +
        'INNER JOIN "users" ON "users"."ref_id" = "posts"."author_id" ' +
        'WHERE "users"."deleted_at" IS NULL AND "users"."country_ref" = ? AND "posts"."deleted_at" IS NULL'
    );
    expect(queries[0].bindings).toEqual(['GB']);
  });

  it('exposes the resolved keys on the relation', () => {
    const posts = persistedCountry(1).posts();
    const custom = persistedCountry(1).contributedPosts();

    expect(posts).toBeInstanceOf(HasManyThrough);
    expect(custom).toBeInstanceOf(HasManyThrough);
    expect(persistedCountry(1).topPost()).toBeInstanceOf(HasOneThrough);

    expect([
      posts.getFirstKeyName(),
      posts.getForeignKeyName(),
      posts.getLocalKeyName(),
      posts.getSecondLocalKeyName(),
    ]).toEqual(['country_id', 'user_id', 'id', 'id']);

    expect([
      custom.getFirstKeyName(),
      custom.getForeignKeyName(),
      custom.getLocalKeyName(),
      custom.getSecondLocalKeyName(),
    ]).toEqual(['country_ref', 'author_id', 'code', 'ref_id']);
  });

  // -------------------------------------------------------------------------
  // Eager loads
  // -------------------------------------------------------------------------

  it('eager loads every parent with one joined where-in, not a stacked parent key', async () => {
    const queries = useSelectQueue([
      [
        { id: 1, name: 'Wales' },
        { id: 2, name: 'Scotland' },
      ],
      [
        { id: 10, user_id: 3, title: 'Welsh one', laravel_through_key: 1 },
        { id: 11, user_id: 4, title: 'Welsh two', laravel_through_key: 1 },
        { id: 12, user_id: 5, title: 'Scots one', laravel_through_key: 2 },
      ],
    ]);

    const countries = await Country.query().orderBy('id').with('posts').get();

    // one select for the parents and one for the whole relation: no N+1
    expect(queries).toHaveLength(2);
    expect(queries[1].sql).toBe(
      'SELECT "posts".*, "users"."country_id" as "laravel_through_key" FROM "posts" ' +
        'INNER JOIN "users" ON "users"."id" = "posts"."user_id" ' +
        'WHERE "users"."deleted_at" IS NULL AND "users"."country_id" IN (?, ?) AND "posts"."deleted_at" IS NULL'
    );
    expect(queries[1].bindings).toEqual([1, 2]);

    expect((countries[0].getRelation('posts') as EnsembleCollection<Post>).map((p) => p.getAttribute('title'))).toEqual(
      ['Welsh one', 'Welsh two']
    );
    expect((countries[1].getRelation('posts') as EnsembleCollection<Post>).map((p) => p.getAttribute('title'))).toEqual(
      ['Scots one']
    );
  });

  it('eager loads a has-one-through with at most one model per parent', async () => {
    const queries = useSelectQueue([
      [
        { id: 1, name: 'Wales' },
        { id: 2, name: 'Scotland' },
        { id: 3, name: 'Atlantica' },
      ],
      [
        { id: 10, title: 'Welsh one', laravel_through_key: 1 },
        { id: 11, title: 'Welsh two', laravel_through_key: 1 },
        { id: 12, title: 'Scots one', laravel_through_key: 2 },
      ],
    ]);

    const countries = await Country.query().orderBy('id').with('topPost').get();

    expect(queries).toHaveLength(2);
    expect((countries[0].getRelation('topPost') as Post).getAttribute('title')).toBe('Welsh one');
    expect((countries[1].getRelation('topPost') as Post).getAttribute('title')).toBe('Scots one');
    expect(countries[2].getRelation('topPost')).toBeNull();
  });

  it('eager loads the relations hanging off through-loaded models', async () => {
    const queries = useSelectQueue([
      [{ id: 1, name: 'Wales' }],
      [{ id: 10, user_id: 3, title: 'Welsh one', laravel_through_key: 1 }],
      [{ id: 20, post_id: 10, approved: 1 }],
    ]);

    const countries = await Country.query().with('posts.comments').get();

    expect(queries).toHaveLength(3);
    expect(queries[2].sql).toBe('SELECT * FROM "comments" WHERE "post_id" IN (?)');

    const posts = countries[0].getRelation('posts') as EnsembleCollection<Post>;
    const comments = posts[0].getRelation('comments') as EnsembleCollection<Comment>;
    expect(comments).toHaveLength(1);
    expect(comments[0].getAttribute('id')).toBe(20);
  });

  it('lets an eager-load callback constrain the joined query', async () => {
    const queries = useSelectQueue([
      [{ id: 1, name: 'Wales' }],
      [{ id: 10, title: 'Welsh one', laravel_through_key: 1, views: 50 }],
    ]);

    const countries = await Country.query()
      .with({
        posts: (relation: any) => relation.getQuery().where('posts.views', '>', 10),
      })
      .get();

    expect(queries[1].sql).toContain('"posts"."views" > ?');
    expect(queries[1].bindings).toEqual([1, 10]);
    expect(countries[0].getRelation('posts')).toHaveLength(1);
  });

  it('applies a related model global scope to the joined through query', async () => {
    Post.addGlobalScope('popular', (builder: any) => builder.where('posts.views', '>', 100));

    const queries = useSelectQueue([
      [{ id: 1, name: 'Wales' }],
      [{ id: 10, title: 'Welsh one', laravel_through_key: 1, views: 500 }],
    ]);

    await Country.query().with('posts').get();

    expect(queries[1].sql).toContain('"posts"."views" > ?');
  });

  // -------------------------------------------------------------------------
  // The eager-load contract this ticket relies on for other relations
  // -------------------------------------------------------------------------

  it('eager loads has-many parents without pinning the first parent', async () => {
    const queries = useSelectQueue([
      [
        { id: 1, name: 'Ada' },
        { id: 2, name: 'Grace' },
      ],
      [
        { id: 10, user_id: 1, title: 'One' },
        { id: 11, user_id: 2, title: 'Two' },
      ],
    ]);

    const users = await User.query().orderBy('id').with('posts').get();

    expect(queries[1].sql).toBe('SELECT * FROM "posts" WHERE "user_id" IN (?, ?) AND "posts"."deleted_at" IS NULL');
    expect((users[0].getRelation('posts') as EnsembleCollection<Post>).map((p) => p.getAttribute('title'))).toEqual([
      'One',
    ]);
    expect((users[1].getRelation('posts') as EnsembleCollection<Post>).map((p) => p.getAttribute('title'))).toEqual([
      'Two',
    ]);
  });

  it('eager loads belongs-to-many parents through the pivot for every row', async () => {
    const queries = useSelectQueue([
      [
        { id: 1, name: 'Ada' },
        { id: 2, name: 'Grace' },
      ],
      [
        { id: 5, name: 'Admin', pivot_staff_id: 1 },
        { id: 6, name: 'Editor', pivot_staff_id: 1 },
        { id: 5, name: 'Admin', pivot_staff_id: 2 },
      ],
    ]);

    const staff = await Staff.query().orderBy('id').with('roles').get();

    // the eager query joins the pivot the relation reads its keys from
    expect(queries[1].sql).toBe(
      'SELECT "roles".*, "role_staff"."staff_id" as "pivot_staff_id", "role_staff"."role_id" as "pivot_role_id" ' +
        'FROM "roles" INNER JOIN "role_staff" ON "roles"."id" = "role_staff"."role_id" ' +
        'WHERE "role_staff"."staff_id" IN (?, ?)'
    );
    expect(queries[1].bindings).toEqual([1, 2]);

    expect((staff[0].getRelation('roles') as EnsembleCollection<Role>).map((r) => r.getAttribute('name'))).toEqual([
      'Admin',
      'Editor',
    ]);
    expect((staff[1].getRelation('roles') as EnsembleCollection<Role>).map((r) => r.getAttribute('name'))).toEqual([
      'Admin',
    ]);
  });

  // -------------------------------------------------------------------------
  // Existence and aggregate sub-queries
  // -------------------------------------------------------------------------

  it('correlates an existence sub-select through the joined table', () => {
    expect(Country.query().has('posts').toSql()).toBe(
      'SELECT * FROM "countries" WHERE EXISTS (SELECT * FROM "posts" ' +
        'INNER JOIN "users" ON "users"."id" = "posts"."user_id" ' +
        'WHERE "users"."deleted_at" IS NULL AND "countries"."id" = "users"."country_id" ' +
        'AND "posts"."deleted_at" IS NULL)'
    );
  });

  it('compares a counted through sub-select', () => {
    const builder = Country.query().has('posts', '>=', 2);

    expect(builder.toSql()).toBe(
      'SELECT * FROM "countries" WHERE (SELECT COUNT(*) as aggregate FROM "posts" ' +
        'INNER JOIN "users" ON "users"."id" = "posts"."user_id" ' +
        'WHERE "users"."deleted_at" IS NULL AND "countries"."id" = "users"."country_id" ' +
        'AND "posts"."deleted_at" IS NULL) >= ?'
    );
    expect(builder.getBindings()).toEqual([2]);
  });

  it('inverts the through existence check for a "does not have" condition', () => {
    expect(Country.query().doesntHave('posts').toSql()).toBe(
      'SELECT * FROM "countries" WHERE NOT EXISTS (SELECT * FROM "posts" ' +
        'INNER JOIN "users" ON "users"."id" = "posts"."user_id" ' +
        'WHERE "users"."deleted_at" IS NULL AND "countries"."id" = "users"."country_id" ' +
        'AND "posts"."deleted_at" IS NULL)'
    );
  });

  it('constrains the correlated through sub-select with a whereHas callback', () => {
    const builder = Country.query().whereHas('posts', (query: any) => query.where('views', '>', 10));

    expect(builder.toSql()).toContain('"countries"."id" = "users"."country_id"');
    expect(builder.toSql()).toContain('"views" > ?');
    expect(builder.getBindings()).toEqual([10]);
  });

  it('correlates a custom-key through existence check on the named columns', () => {
    expect(Country.query().has('contributedPosts').toSql()).toBe(
      'SELECT * FROM "countries" WHERE EXISTS (SELECT * FROM "posts" ' +
        'INNER JOIN "users" ON "users"."ref_id" = "posts"."author_id" ' +
        'WHERE "users"."deleted_at" IS NULL AND "countries"."code" = "users"."country_ref" ' +
        'AND "posts"."deleted_at" IS NULL)'
    );
  });

  it('groups an aggregate over the through table key', async () => {
    const queries = useSelectQueue([
      [
        { id: 1, name: 'Wales' },
        { id: 2, name: 'Scotland' },
      ],
      [
        { aggregate_key: 1, aggregate: 2 },
        { aggregate_key: 2, aggregate: 1 },
      ],
    ]);

    const countries = await Country.query().withCount('posts').get();

    expect(queries[1].sql).toBe(
      'SELECT "users"."country_id" as "aggregate_key", COUNT(*) as aggregate FROM "posts" ' +
        'INNER JOIN "users" ON "users"."id" = "posts"."user_id" ' +
        'WHERE "users"."deleted_at" IS NULL AND "users"."country_id" IN (?, ?) AND "posts"."deleted_at" IS NULL ' +
        'GROUP BY "users"."country_id"'
    );
    expect(queries[1].bindings).toEqual([1, 2]);
    expect(countries[0].getAttribute('posts_count')).toBe(2);
    expect(countries[1].getAttribute('posts_count')).toBe(1);
  });

  it('wraps an aggregate column in the related table of a through join', async () => {
    const queries = useSelectQueue([[{ id: 1, name: 'Wales' }], [{ aggregate_key: 1, aggregate: 60 }]]);

    const countries = await Country.query().withSum('posts', 'views').get();

    expect(queries[1].sql).toContain('SUM("posts"."views") as aggregate');
    expect(countries[0].getAttribute('posts_sum_views')).toBe(60);
  });

  it('refuses a correlated existence check when the through table is the parent table', () => {
    class Region extends Ensemble {
      static fillable: string[] = ['name'];

      getTable(): string {
        return 'regions';
      }

      neighbourPosts() {
        return this.hasManyThrough(Post, Region);
      }
    }

    expect(() => Region.query().has('neighbourPosts').toSql()).toThrow(/shares its parent table/);
  });

  // -------------------------------------------------------------------------
  // Trashed rows
  // -------------------------------------------------------------------------

  it('lifts the related soft-delete filter on eager through loads when asked', async () => {
    const queries = useSelectQueue([
      [{ id: 1, name: 'Wales' }],
      [{ id: 10, title: 'Trashed post', laravel_through_key: 1 }],
    ]);

    await Country.query().withTrashedRelations().with('posts').get();

    expect(queries[1].sql).toContain('"users"."deleted_at" IS NULL');
    expect(queries[1].sql).not.toContain('"posts"."deleted_at"');
  });

  it('drops the through-model filter only for withTrashedParents', async () => {
    const queries = useRecorder();
    await persistedCountry(1).posts().withTrashedParents().getResults();

    expect(queries[0].sql).not.toContain('"users"."deleted_at"');
    expect(queries[0].sql).toContain('"posts"."deleted_at" IS NULL');
  });

  it('touches related rows with a plain update keyed by their primary key', async () => {
    const queries = useSelectQueue([[{ id: 10, title: 'Welsh one', laravel_through_key: 1 }], []]);

    await persistedCountry(1).posts().touch();

    expect(queries).toHaveLength(2);
    expect(queries[0].sql).toContain('INNER JOIN "users"');
    expect(queries[1].sql).toBe(
      'UPDATE "posts" SET "updated_at" = ? WHERE "id" IN (?) AND "posts"."deleted_at" IS NULL'
    );
    expect(queries[1].bindings[1]).toBe(10);
  });
});
