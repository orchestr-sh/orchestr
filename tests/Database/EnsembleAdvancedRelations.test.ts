/**
 * Advanced Ensemble relations, pinned as SQL
 *
 * The one-of-many winner sub-select, its per-grammar compilation, the existence
 * and aggregate paths that must carry the same constraint, and the statements a
 * chaperoned inverse writes on save and delete. The SQLite suite proves the same
 * machinery behaves against a real database.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { ChaperoneRegistry } from '@/Database/Ensemble/Relations/Concerns/ChaperonesInverse';
import { MorphMap } from '@/Database/Ensemble/Relations/MorphMap';
import { recordAdapter, type ExecutedQuery } from './Query/support';

// ---------------------------------------------------------------------------
// Recording helpers
// ---------------------------------------------------------------------------

function useDriver(driver: string, queues: any[][] = []): ExecutedQuery[] {
  const { adapter, queries } = recordAdapter();
  const remaining = [...queues];

  vi.mocked(adapter.select).mockImplementation(async (sql: string, bindings: any[] = []) => {
    queries.push({ method: 'select', sql, bindings });
    return remaining.shift() ?? [];
  });

  const manager = new DatabaseManager({
    default: 'test',
    connections: {
      test: { adapter: 'recording', driver, database: ':memory:' },
    },
  });
  manager.registerAdapter('recording', () => adapter);
  Ensemble.setConnectionResolver(manager);

  return queries;
}

// ---------------------------------------------------------------------------
// Test models
// ---------------------------------------------------------------------------

class User extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'users';
  }

  posts() {
    return this.hasMany(Post, 'user_id');
  }

  latestPost() {
    return this.hasOne(Post, 'user_id').latestOfMany('created_at');
  }

  oldestPost() {
    return this.hasOne(Post, 'user_id').oldestOfMany('created_at');
  }

  cappedPost() {
    return this.hasOne(Post, 'user_id').ofMany('views', 'max', (query: any) => query.where('views', '>', 10));
  }

  rankedPosts() {
    return this.hasOne(Post, 'user_id').ofMany({ views: 'max', created_at: 'min' });
  }

  firstPost() {
    return this.hasOne(Post, 'user_id').one();
  }

  limitedPosts() {
    return this.hasMany(Post, 'user_id').limit(2);
  }

  profileWithDefault() {
    return this.hasOne(Profile, 'user_id').withDefault({ bio: 'No bio yet.' });
  }

  latestImage() {
    return this.morphOne(Image, 'imageable').latestOfMany('created_at');
  }
}

class Post extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['user_id', 'title', 'views'];

  getTable(): string {
    return 'posts';
  }

  user() {
    return this.belongsTo(User, 'user_id');
  }
}

class Comment extends Ensemble {
  static fillable: string[] = ['post_id', 'imageable_id', 'imageable_type', 'approved'];

  getTable(): string {
    return 'comments';
  }

  post() {
    return this.belongsTo(Post, 'post_id');
  }

  chaperonedPost() {
    return this.belongsTo(Post, 'post_id', undefined, 'chaperonedPost').chaperone();
  }

  chaperonedDefaultPost() {
    return this.belongsTo(Post, 'post_id', undefined, 'chaperonedDefaultPost').chaperoneWithDefault({
      title: 'Ghost post',
    });
  }

  stampedPost() {
    return this.belongsTo(Post, 'post_id', undefined, 'stampedPost').chaperone(['published_at']);
  }

  imageable() {
    return this.morphTo('imageable').chaperone();
  }
}

class Profile extends Ensemble {
  static fillable: string[] = ['user_id', 'bio'];

  getTable(): string {
    return 'profiles';
  }
}

class Image extends Ensemble {
  static fillable: string[] = ['imageable_id', 'imageable_type', 'size'];

  getTable(): string {
    return 'images';
  }

  imageable() {
    return this.morphTo('imageable');
  }
}

describe('Ensemble advanced relations (compiled SQL)', () => {
  const users = [
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Grace' },
  ];

  beforeEach(() => {
    useDriver('sqlite');
    MorphMap.set({ post: Post, user: User, image: Image });
  });

  afterEach(() => {
    ChaperoneRegistry.clear();
    MorphMap.clear();
  });

  // -------------------------------------------------------------------------
  // One of many: the winner sub-select
  // -------------------------------------------------------------------------

  it('ranks the winner inside a direct read of the relation', async () => {
    const ada = new User({ id: 1, name: 'Ada' }, true);
    ada.exists = true;

    const queries = useDriver('sqlite', [[{ id: 9, user_id: 1 }]]);
    await ada.latestPost().getResults();

    expect(queries[0].sql).toBe(
      'SELECT * FROM "posts" WHERE "user_id" = ? AND "posts"."id" in (' +
        'select "posts_one_of_many"."id" from (' +
        'SELECT "posts"."id", row_number() over (partition by "posts"."user_id" ' +
        'order by "posts"."created_at" desc, "posts"."id" desc) as "one_of_many_row" ' +
        'FROM "posts" WHERE "posts"."deleted_at" IS NULL' +
        ') as "posts_one_of_many" where "posts_one_of_many"."one_of_many_row" <= 1' +
        ') AND "posts"."deleted_at" IS NULL LIMIT 1'
    );
    expect(queries[0].bindings).toEqual([1]);
  });

  it("loads every parent's winner in one eager statement", async () => {
    const queries = useDriver('sqlite', [users, [{ id: 9, user_id: 1 }]]);

    const loaded = await User.query().with('latestPost').get();

    expect(queries).toHaveLength(2);
    expect(queries[1].sql).toContain('"posts"."id" in (select "posts_one_of_many"."id"');
    expect(queries[1].sql).toContain('row_number() over (partition by "posts"."user_id"');
    expect(queries[1].sql).toContain('"posts_one_of_many"."one_of_many_row" <= 1');
    expect(queries[1].bindings).toEqual([1, 2]);
    expect(loaded[0].getRelation('latestPost').getAttribute('id')).toBe(9);
    expect(loaded[1].getRelation('latestPost')).toBeNull();
  });

  it('ranks oldest rather than newest for oldestOfMany', async () => {
    const queries = useDriver('sqlite', [users, []]);
    await User.query().with('oldestPost').get();

    expect(queries[1].sql).toContain('order by "posts"."created_at" asc, "posts"."id" asc');
  });

  it('runs ofMany constraints inside the ranking and keeps binding order', async () => {
    const queries = useDriver('sqlite', [users, []]);
    await User.query().with('cappedPost').get();

    // The constraint belongs to the sub-select, between its FROM and the rank
    // filter, and its binding precedes nothing it does not follow in the text.
    expect(queries[1].sql).toContain('FROM "posts" WHERE "views" > ? AND "posts"."deleted_at" IS NULL');
    expect(queries[1].bindings).toEqual([1, 2, 10]);
  });

  it('chains multiple ofMany aggregates into one ranking', async () => {
    const queries = useDriver('sqlite', [users, []]);
    await User.query().with('rankedPosts').get();

    expect(queries[1].sql).toContain('order by "posts"."views" desc, "posts"."created_at" asc, "posts"."id" desc');
  });

  it('orders the generic one() variant by the primary key alone', async () => {
    const queries = useDriver('sqlite', [users, []]);
    await User.query().with('firstPost').get();

    expect(queries[1].sql).toContain('order by "posts"."id" asc');
  });

  it('widens the group window for limit() on a has-many relation', async () => {
    const queries = useDriver('sqlite', [users, []]);
    await User.query().with('limitedPosts').get();

    expect(queries[1].sql).toContain('order by "posts"."id" asc');
    expect(queries[1].sql).toContain('"posts_one_of_many"."one_of_many_row" <= 2');
  });

  it('partitions morph rankings by key and type, binding the class twice', async () => {
    const queries = useDriver('sqlite', [users, []]);
    await User.query().with('latestImage').get();

    expect(queries[1].sql).toContain('partition by "images"."imageable_id", "images"."imageable_type"');
    expect(queries[1].sql).toContain('FROM "images" WHERE "images"."imageable_type" = ?');
    expect(queries[1].bindings).toEqual([1, 2, 'user', 'user']);
  });

  it('qualifies every column the ranking names', async () => {
    const queries = useDriver('sqlite', [users, []]);
    await User.query().with('latestPost').get();

    const subQuery = queries[1].sql.slice(queries[1].sql.indexOf('row_number()'));
    // No bare column names inside the derived table or its outer reference.
    expect(subQuery).not.toMatch(/[( ]"created_at"/);
    expect(subQuery).not.toMatch(/[( ]"user_id"/);
    expect(subQuery).toContain('"posts"."user_id"');
    expect(subQuery).toContain('"posts_one_of_many"."one_of_many_row"');
  });

  // -------------------------------------------------------------------------
  // Existence and aggregate compatibility
  // -------------------------------------------------------------------------

  it('embeds the winner constraint in the existence sub-select', () => {
    const builder = User.query().has('latestPost');

    expect(builder.toSql()).toBe(
      'SELECT * FROM "users" WHERE EXISTS (SELECT * FROM "posts" ' +
        'WHERE "posts"."id" in (select "posts_one_of_many"."id" from (' +
        'SELECT "posts"."id", row_number() over (partition by "posts"."user_id" ' +
        'order by "posts"."created_at" desc, "posts"."id" desc) as "one_of_many_row" ' +
        'FROM "posts" WHERE "posts"."deleted_at" IS NULL' +
        ') as "posts_one_of_many" where "posts_one_of_many"."one_of_many_row" <= 1) ' +
        'AND "users"."id" = "posts"."user_id" AND "posts"."deleted_at" IS NULL)'
    );
    expect(builder.getBindings()).toEqual([]);
  });

  it('counts winners, not the whole group, for withCount', async () => {
    const queries = useDriver('sqlite', [[users[0]], [{ aggregate_key: 1, aggregate: 1 }]]);

    const [user] = await User.query().withCount('latestPost').get();

    expect(queries[1].sql).toContain('"posts"."id" in (select "posts_one_of_many"."id"');
    expect(queries[1].sql).toContain('SELECT "posts"."user_id" as "aggregate_key", COUNT(*) as aggregate');
    expect(user.getAttribute('latest_post_count')).toBe(1);
  });

  it('still declines a polymorphic inverse without a single table', async () => {
    // MorphTo's guard lives on the relation, not the builder, and survives here.
    expect(() => Image.query().has('imageable')).toThrow(/does not support existence/);
  });

  // -------------------------------------------------------------------------
  // Grammar differences
  // -------------------------------------------------------------------------

  it('compiles the winner ranking with MySQL backticks', async () => {
    const queries = useDriver('mysql', [users, []]);
    await User.query().with('latestPost').get();

    expect(queries[1].sql).toBe(
      'SELECT * FROM `posts` WHERE `user_id` IN (?, ?) AND `posts`.`id` in (' +
        'select `posts_one_of_many`.`id` from (' +
        'SELECT `posts`.`id`, row_number() over (partition by `posts`.`user_id` ' +
        'order by `posts`.`created_at` desc, `posts`.`id` desc) as `one_of_many_row` ' +
        'FROM `posts` WHERE `posts`.`deleted_at` IS NULL' +
        ') as `posts_one_of_many` where `posts_one_of_many`.`one_of_many_row` <= 1' +
        ') AND `posts`.`deleted_at` IS NULL'
    );
  });

  it('compiles the winner ranking with PostgreSQL double quotes', async () => {
    const queries = useDriver('postgres', [users, []]);
    await User.query().with('latestPost').get();

    expect(queries[1].sql).toContain('"posts_one_of_many"."one_of_many_row" <= 1');
    expect(queries[1].sql).toContain('partition by "posts"."user_id"');
    expect(queries[1].sql).not.toContain('`');
  });

  it('compiles the winner ranking with the MariaDB grammar', async () => {
    const queries = useDriver('mariadb', [users, []]);
    await User.query().with('latestPost').get();

    expect(queries[1].sql).toContain('`posts_one_of_many`.`one_of_many_row` <= 1');
  });

  // -------------------------------------------------------------------------
  // Default models
  // -------------------------------------------------------------------------

  it('reads a has-one default without touching the database', async () => {
    const ada = new User({ id: 1, name: 'Ada' }, true);
    ada.exists = true;

    const queries = useDriver('sqlite', [[]]);
    const profile = await ada.profileWithDefault().getResults();

    expect(profile).toBeInstanceOf(Profile);
    expect(profile!.exists).toBe(false);
    expect(profile!.getAttribute('bio')).toBe('No bio yet.');
    expect(profile!.getAttribute('user_id')).toBe(1);
    expect(queries.map((query) => query.method)).toEqual(['select']);
  });

  it('keeps eager defaults only where the relation row is missing', async () => {
    const queries = useDriver('sqlite', [users, [{ id: 5, user_id: 1, bio: 'Real' }]]);

    const loaded = await User.query().with('profileWithDefault').get();

    expect(loaded[0].getRelation('profileWithDefault').getAttribute('bio')).toBe('Real');
    expect(loaded[0].getRelation('profileWithDefault').exists).toBe(true);
    expect(loaded[1].getRelation('profileWithDefault').exists).toBe(false);
    expect(queries).toHaveLength(2);
    expect(queries.map((query) => query.method)).toEqual(['select', 'select']);

    // The default survives serialization as a nested object.
    expect(loaded[1].toObject().profileWithDefault).toMatchObject({ bio: 'No bio yet.' });
  });

  it('inserts a saved default with its link columns', async () => {
    const ada = new User({ id: 1, name: 'Ada' }, true);
    ada.exists = true;

    const queries = useDriver('sqlite', [[]]);
    const profile = (await ada.profileWithDefault().getResults())!;
    await profile.save();

    const insert = queries.find((query) => query.method === 'insert');
    expect(insert).toBeDefined();
    expect(insert!.sql).toContain('"user_id"');
    expect(insert!.bindings).toContain(1);
  });

  // -------------------------------------------------------------------------
  // Chaperone lifecycle statements
  // -------------------------------------------------------------------------

  it('touches the owner row with a plain update when the child saves', async () => {
    const queries = useDriver('sqlite');
    const comment = new Comment({ id: 3, post_id: 7 }, true);
    comment.exists = true;

    await comment.chaperonedPost();
    comment.setAttribute('approved', true);
    await comment.save();

    const updates = queries.filter((query) => query.method === 'update');
    expect(updates).toHaveLength(2);
    expect(updates[1].sql).toBe('UPDATE "posts" SET "updated_at" = ? WHERE "id" = ?');
    expect(updates[1].bindings).toEqual([expect.any(Date), 7]);
  });

  it('writes only the configured touch columns', async () => {
    const queries = useDriver('sqlite');
    const comment = new Comment({ id: 3, post_id: 7 }, true);
    comment.exists = true;

    await comment.stampedPost();
    comment.setAttribute('approved', true);
    await comment.save();

    const touch = queries.filter((query) => query.method === 'update')[1];
    expect(touch.sql).toBe('UPDATE "posts" SET "published_at" = ? WHERE "id" = ?');
  });

  it('nulls the child reference before the row is deleted', async () => {
    const queries = useDriver('sqlite');
    const comment = new Comment({ id: 4, post_id: 7 }, true);
    comment.exists = true;

    await comment.chaperonedPost();
    expect(await comment.delete()).toBe(true);

    const clean = queries.find((query) => query.method === 'update');
    expect(clean!.sql).toBe('UPDATE "comments" SET "post_id" = ? WHERE "id" = ?');
    expect(clean!.bindings).toEqual([null, 4]);

    const removal = queries.find((query) => query.method === 'delete');
    expect(removal!.sql).toBe('DELETE FROM "comments" WHERE "id" = ?');
  });

  it('runs the morph chaperone against the typed owner table', async () => {
    const queries = useDriver('sqlite');
    const comment = new Comment({ id: 5, imageable_id: 4, imageable_type: 'post' }, true);
    comment.exists = true;

    await comment.imageable();
    comment.setAttribute('approved', true);
    await comment.save();

    const touch = queries.filter((query) => query.method === 'update')[1];
    expect(touch.sql).toBe('UPDATE "posts" SET "updated_at" = ? WHERE "id" = ?');
    expect(touch.bindings).toEqual([expect.any(Date), 4]);
  });

  it('declines to touch when the child references no owner', async () => {
    const queries = useDriver('sqlite');
    const comment = new Comment({ id: 6 }, true);
    comment.exists = true;

    await comment.chaperonedPost();
    comment.setAttribute('approved', true);
    await comment.save();

    expect(queries.filter((query) => query.method === 'update').length).toBe(1);
    expect(queries.find((query) => query.method === 'update')!.sql).toContain('"comments"');
  });

  it('runs an explicit relation touch against the constrained owner query', async () => {
    const queries = useDriver('sqlite');
    const comment = new Comment({ id: 7, post_id: 7 }, true);
    comment.exists = true;

    await comment.post().touch();

    const touch = queries.find((query) => query.method === 'update');
    expect(touch!.sql).toBe('UPDATE "posts" SET "updated_at" = ? WHERE "id" = ? AND "posts"."deleted_at" IS NULL');
    expect(touch!.bindings).toEqual([expect.any(Date), 7]);
  });

  it('keeps a default model out of the child reads and writes alike', async () => {
    const queries = useDriver('sqlite');
    const comment = new Comment({ id: 8, post_id: 999 }, true);
    comment.exists = true;

    const owner = (await comment.chaperonedDefaultPost().getResults())!;

    // The read selected the owner and found nothing: one select, no writes, and
    // the fallback is an unsaved default rather than a created row.
    expect(queries.map((query) => query.method)).toEqual(['select']);
    expect(owner instanceof Post).toBe(true);
    expect(owner.exists).toBe(false);
    expect(owner.getAttribute('title')).toBe('Ghost post');
  });
});
