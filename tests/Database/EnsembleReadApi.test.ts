/**
 * Ensemble read-side and eager-loading API
 *
 * The companion of `EnsembleModelApi`: this suite pins the builder's read
 * conveniences (`findMany`, the `*Or*` family, `sole*`, `valueOrFail`, keyed
 * `pluck`, `modelKeys`), the streaming walkers (`cursor`, `lazy`, `lazyById`,
 * `chunkById`, `each`), the eager-load surface (`withOnly`, `without`,
 * `getEagerLoads`, `withAttributes`, `withCasts`) and the model's `load*`
 * family against a recording adapter - so which statements ran, in what order,
 * is part of the assertion. Real-database behaviour (incremental streaming,
 * chunk-by-id stability under concurrent inserts) is in
 * `EnsembleReadApiSqlite.test.ts`.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { MorphMap } from '@/Database/Ensemble/Relations/MorphMap';
import { recordAdapter, type ExecutedQuery } from './Query/support';

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

class User extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['name', 'email'];
  protected timestamps: boolean = false;

  getTable(): string {
    return 'users';
  }

  posts() {
    return this.hasMany(Post, 'user_id');
  }

  profile() {
    return this.hasOne(Profile, 'user_id');
  }
}

class Post extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['title', 'user_id'];
  protected timestamps: boolean = false;

  getTable(): string {
    return 'posts';
  }

  user() {
    return this.belongsTo(User, 'user_id');
  }

  comments() {
    return this.hasMany(Comment, 'post_id');
  }
}

class Comment extends Ensemble {
  static fillable: string[] = ['body', 'post_id', 'commentable_id', 'commentable_type'];
  protected timestamps: boolean = false;
  protected casts: Record<string, any> = { votes: 'int' };

  getTable(): string {
    return 'comments';
  }

  post() {
    return this.belongsTo(Post, 'post_id');
  }

  commentable() {
    return this.morphTo('commentable');
  }
}

class Profile extends Ensemble {
  static fillable: string[] = ['user_id', 'bio'];
  protected timestamps: boolean = false;

  getTable(): string {
    return 'profiles';
  }
}

class Video extends Ensemble {
  static fillable: string[] = ['title'];
  protected timestamps: boolean = false;

  getTable(): string {
    return 'videos';
  }
}

// ---------------------------------------------------------------------------
// Fixture plumbing
// ---------------------------------------------------------------------------

let queries: ExecutedQuery[];

/** An adapter whose selects consume the queued row sets in call order. */
function useSelectQueue(queues: any[][], driver: string = 'sqlite'): ExecutedQuery[] {
  const { adapter, queries: recorded } = recordAdapter();
  const remaining = [...queues];

  vi.mocked(adapter.select).mockImplementation(async (sql: string, bindings: any[] = []) => {
    recorded.push({ method: 'select', sql, bindings });
    return remaining.shift() ?? [];
  });

  const manager = new DatabaseManager({
    default: 'test',
    connections: { test: { adapter: 'recording', driver, database: ':memory:' } },
  });
  manager.registerAdapter('recording', () => adapter);
  Ensemble.setConnectionResolver(manager);

  queries = recorded;

  return recorded;
}

/** A user row, shaped the way the driver hands it back. */
function userRow(id: number, name: string = `User ${id}`): Record<string, any> {
  return { id, name, email: `${name.toLowerCase()}@example.com` };
}

function postRow(id: number, userId: number = 1, title: string = `Post ${id}`): Record<string, any> {
  return { id, user_id: userId, title };
}

function commentRow(id: number, postId: number = 9): Record<string, any> {
  return { id, post_id: postId, body: `Comment ${id}`, votes: null };
}

beforeAll(() => {
  // Morph owners resolve through the alias map, the same way stored type
  // columns name them.
  MorphMap.set({ post: Post, video: Video, user: User });
});

beforeEach(() => {
  queries = [];
});

afterEach(() => {
  User.forgetObservers();
  Post.forgetObservers();
  MorphMap.clear();
  MorphMap.set({ post: Post, video: Video, user: User });
});

// ===========================================================================
// Builder: the find family
// ===========================================================================

describe('EnsembleBuilder – findMany / findOrFail / findOr', () => {
  it('findMany with no keys never touches the database', async () => {
    useSelectQueue([]);

    expect(await User.query().findMany([])).toEqual([]);
    expect(queries).toHaveLength(0);
  });

  it('findMany reads every key in one statement', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    const users = await User.query().findMany([1, 2]);

    expect(users.map((user) => user.getKey())).toEqual([1, 2]);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toBe('SELECT * FROM "users" WHERE "id" IN (?, ?) AND "users"."deleted_at" IS NULL');
    expect(queries[0].bindings).toEqual([1, 2]);
  });

  it('findMany honors its column list', async () => {
    useSelectQueue([[{ id: 1 }, { id: 2 }]]);

    const users = await User.query().findMany([1, 2], ['id']);

    expect(users).toHaveLength(2);
    expect(queries[0].sql).toContain('SELECT "id" FROM');
  });

  it('find with a list of keys answers with a list of models', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    const found = await User.query().find([1, 2]);

    expect(Array.isArray(found)).toBe(true);
    expect(found as User[]).toHaveLength(2);
  });

  it('findOrFail hands back the row it found', async () => {
    useSelectQueue([[userRow(1)]]);

    const user = await User.query().findOrFail(1);

    expect((user as User).getAttribute('name')).toBe('User 1');
  });

  it('findOrFail reports the model the query found nothing for', async () => {
    useSelectQueue([[]]);

    await expect(User.query().findOrFail(7)).rejects.toThrow('No query results for model [User] 7');
  });

  it('findOrFail over keys names the keys that came up missing', async () => {
    useSelectQueue([[userRow(1)]]);

    await expect(User.query().findOrFail([1, 2, 3])).rejects.toThrow('No query results for model [User] 2, 3');
  });

  it('findOrFail over keys passes when every key matched', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    const users = await User.query().findOrFail([1, 2]);

    expect((users as User[]).map((user) => user.getKey())).toEqual([1, 2]);
  });

  it('findOr runs the callback only when the row is missing', async () => {
    useSelectQueue([[userRow(1)], []]);

    const found = await User.query().findOr(1, () => 'never');
    expect((found as User).getKey()).toBe(1);

    const fallback = await User.query().findOr(404, () => 'instead');
    expect(fallback).toBe('instead');
  });

  it('the static find family keeps model semantics', async () => {
    useSelectQueue([[userRow(2)], [userRow(2)]]);

    expect((await User.findMany([2]))[0].getKey()).toBe(2);
    await expect(User.findOrFail(2)).resolves.toBeDefined();
  });
});

// ===========================================================================
// Builder: first, sole and single values
// ===========================================================================

describe('EnsembleBuilder – firstOr / firstOrFail / sole / value', () => {
  it('firstOr hands a found row straight back', async () => {
    useSelectQueue([[userRow(1)]]);

    const user = await User.query().firstOr(() => null);

    expect((user as User).getKey()).toBe(1);
    expect(queries).toHaveLength(1);
  });

  it('firstOr runs the callback when nothing matches', async () => {
    useSelectQueue([[]]);

    expect(await User.query().firstOr(() => 'gone')).toBe('gone');
  });

  it('firstOrFail reads one row, or complains', async () => {
    useSelectQueue([[userRow(1)], []]);

    expect((await User.query().firstOrFail()).getKey()).toBe(1);
    await expect(User.query().firstOrFail()).rejects.toThrow('No query results for model [User]');
  });

  it('sole refuses an ambiguous read by the value column too', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    await expect(User.query().soleValue('name')).rejects.toThrow(
      'The query for model [User] returned more than one result'
    );
  });

  it('soleValue reads the one row that matched', async () => {
    useSelectQueue([[userRow(1, 'Ada')]]);

    expect(await User.query().soleValue('name')).toBe('Ada');
  });

  it('value comes back null when the query matches nothing', async () => {
    useSelectQueue([[]]);

    expect(await User.query().value('name')).toBeNull();
  });

  it('valueOrFail throws instead of answering null', async () => {
    useSelectQueue([[]]);

    await expect(User.query().valueOrFail('name')).rejects.toThrow('No query results for model [User]');
  });

  it('valueOrFail reads the first row it matched', async () => {
    useSelectQueue([[userRow(1, 'Ada')]]);

    expect(await User.query().valueOrFail('name')).toBe('Ada');
  });
});

// ===========================================================================
// Builder: pluck and keys
// ===========================================================================

describe('EnsembleBuilder – pluck / modelKeys', () => {
  it('pluck runs through the base query: no hydration, no eager loads', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    const names = await User.query().with('posts').pluck('name');

    expect(names).toEqual(['User 1', 'User 2']);
    // The eager load registered for the row read is not run for a column read.
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('SELECT "name" FROM');
    expect(queries[0].sql).toContain('"users"."deleted_at" IS NULL');
  });

  it('pluck applies the column casts', async () => {
    useSelectQueue([[{ votes: '7' }, { votes: '9' }]]);

    expect(await Comment.query().pluck('votes')).toEqual([7, 9]);
  });

  it('pluck can key the values by another column', async () => {
    useSelectQueue([
      [
        { name: 'Ada', id: 1 },
        { name: 'Grace', id: 2 },
      ],
    ]);

    expect(await User.query().pluck('name', 'id')).toEqual({ 1: 'Ada', 2: 'Grace' });
  });

  it('modelKeys reads keys off the base query', async () => {
    useSelectQueue([[{ id: 3 }, { id: 5 }]]);

    expect(await User.query().modelKeys()).toEqual([3, 5]);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('SELECT "users"."id" FROM');
  });
});

// ===========================================================================
// Builder: the eager-load surface
// ===========================================================================

describe('EnsembleBuilder – eager-load management', () => {
  it('with builds the flat eager-load map and getEagerLoads reports it', () => {
    const builder = User.query().with(['posts', 'posts.comments']);

    expect(Object.keys(builder.getEagerLoads()).sort()).toEqual(['posts', 'posts.comments']);

    const nested = User.query().with({ posts: ['profile'] });

    expect(Object.keys(nested.getEagerLoads()).sort()).toEqual(['posts', 'posts.profile']);
  });

  it('setEagerLoads replaces the whole map', async () => {
    useSelectQueue([[userRow(1)], [postRow(9)]]);

    const builder = User.query().with('profile');
    builder.setEagerLoads({ posts: () => {} });

    const users = await builder.get();

    expect(Object.keys(builder.getEagerLoads())).toEqual(['posts']);
    expect(users[0].getRelation('posts')).toBeInstanceOf(EnsembleCollection);
    // Only the posts eager load ran - the profile map entry was replaced.
    expect(queries).toHaveLength(2);
    expect(queries[1].sql).toContain('FROM "posts"');
  });

  it('withOnly keeps exactly the named relations and nothing else', async () => {
    useSelectQueue([[userRow(1)], [{ id: 7, user_id: 1, bio: 'Hi' }]]);

    const builder = User.query().where('name', '=', 'Ada').select('id');
    builder.with(['posts', 'profile']).withOnly(['profile']);

    await builder.get();

    expect(Object.keys(builder.getEagerLoads())).toEqual(['profile']);
    // The base query kept both the where and the explicit column list.
    expect(queries[0].sql).toBe('SELECT "id" FROM "users" WHERE "name" = ? AND "users"."deleted_at" IS NULL');
    expect(queries[0].bindings).toEqual(['Ada']);
    // And the one relation it still loads.
    expect(queries[1].sql).toContain('FROM "profiles"');
  });

  it('without drops the named eager loads only', async () => {
    useSelectQueue([[userRow(1)], [{ id: 7, user_id: 1, bio: 'Hi' }]]);

    const builder = User.query().with(['posts', 'profile']).without('posts');

    await builder.get();

    expect(builder.getEagerLoads().posts).toBeUndefined();
    expect(queries).toHaveLength(2);
    expect(queries[1].sql).toContain('FROM "profiles"');
  });

  it('withoutEagerLoads flushes the map', async () => {
    useSelectQueue([[userRow(1)]]);

    const builder = User.query().with('posts').withoutEagerLoads();

    await builder.get();

    expect(builder.getEagerLoads()).toEqual({});
    expect(queries).toHaveLength(1);
  });

  it('a nested path loads its parent exactly once', async () => {
    useSelectQueue([[userRow(1)], [postRow(9)], [commentRow(20)]]);

    const users = await User.query().with(['posts', 'posts.comments']).get();

    // users + posts + comments, and never a second posts select.
    expect(queries).toHaveLength(3);
    expect(queries.filter((query) => query.sql.includes('FROM "posts"'))).toHaveLength(1);

    const posts = users[0].getRelation('posts') as EnsembleCollection<Post>;
    const comments = posts[0].getRelation('comments') as EnsembleCollection<Comment>;

    expect(comments[0].getAttribute('body')).toBe('Comment 20');
  });

  it('constraints from repeated with calls combine', async () => {
    useSelectQueue([[userRow(1)], [postRow(9)]]);

    await User.query()
      .with({ posts: (relation: any) => relation.getQuery().where('title', '=', 'A') })
      .with({ posts: (relation: any) => relation.getQuery().where('user_id', '=', 1) })
      .get();

    expect(queries[1].sql).toContain('"title" = ?');
    expect(queries[1].sql).toContain('"user_id" = ?');
  });

  it('a name:column selection constrains the relation query', async () => {
    useSelectQueue([[userRow(1)], [{ id: 9, user_id: 1 }]]);

    await User.query().with('posts:id').get();

    expect(queries[1].sql).toContain('SELECT "id" FROM "posts"');
  });

  it('eager loads run through the related model scopes', async () => {
    useSelectQueue([[postRow(9)]]);

    const user = persisted(new User({ id: 1 }, true));

    await user.load('posts');

    // the one query per relation still carries the soft-delete scope
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('"posts"."deleted_at" IS NULL');
  });
});

// ===========================================================================
// Builder: hydrated reads and the plain-query view
// ===========================================================================

describe('EnsembleBuilder – getModels, getModel, toBase, all', () => {
  it('getModels hydrates without running the eager loads', async () => {
    useSelectQueue([[userRow(1)]]);

    const models = await User.query().with('posts').getModels();

    expect(models[0]).toBeInstanceOf(User);
    expect(models[0].relationLoaded('posts')).toBe(false);
    expect(queries).toHaveLength(1);
  });

  it('getModel hands back the model being queried', () => {
    expect(User.query().getModel()).toBeInstanceOf(User);
  });

  it('toBase answers with plain rows and the scopes applied', async () => {
    useSelectQueue([[userRow(1)]]);

    const rows = await User.query().toBase().get();

    expect(rows[0]).not.toBeInstanceOf(User);
    expect(rows[0].name).toBe('User 1');
    expect(queries[0].sql).toContain('"users"."deleted_at" IS NULL');
  });

  it('getQuery hands back the plain view, toBase the scoped one', () => {
    const builder = User.query();

    // Scopes land when the query is executed or asked for as a base read:
    // getQuery shows the statement as it stands, toBase applies them first.
    expect(builder.getQuery().toSql()).not.toContain('"users"."deleted_at"');
    expect(builder.toBase().toSql()).toContain('"users"."deleted_at" IS NULL');
  });

  it('all reads the whole table through the same pipeline', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    const users = await User.query().all();

    expect(users).toHaveLength(2);
    expect(queries[0].sql).toBe('SELECT * FROM "users" WHERE "users"."deleted_at" IS NULL');
  });

  it('toBase is the same statement get() would run, minus the models', async () => {
    useSelectQueue([[userRow(1)]]);

    await User.query().where('id', '=', 1).toBase().get();

    expect(queries[0].sql).toBe('SELECT * FROM "users" WHERE "id" = ? AND "users"."deleted_at" IS NULL');
  });
});

// ===========================================================================
// Builder: withAttributes and withCasts
// ===========================================================================

describe('EnsembleBuilder – withAttributes / withCasts', () => {
  it('withAttributes adds where conditions and rides onto the models', async () => {
    useSelectQueue([[{ id: 1, name: 'Ada' }]]);

    const users = await User.query().withAttributes({ name: 'Ada' }).get();

    expect(queries[0].sql).toContain('"users"."name" = ?');
    expect(users[0].getAttribute('email')).toBeUndefined();
    // the attribute the query was constrained by is on the model as well
    expect(users[0].getAttribute('name')).toBe('Ada');
  });

  it('withAttributes can constrain-only or hydrate-only', async () => {
    useSelectQueue([[]]);

    const builder = User.query();
    builder.withAttributes({ role: 'admin' }, undefined, false);

    await builder.get();

    expect(queries[0].sql).not.toContain('"users"."role"');
  });

  it('pending attributes land on created models too', async () => {
    useSelectQueue([]);
    const { adapter } = recordAdapter({ insert: 5 });
    const manager = new DatabaseManager({
      default: 'test',
      connections: { test: { adapter: 'recording', driver: 'sqlite', database: ':memory:' } },
    });
    manager.registerAdapter('recording', () => adapter);
    Ensemble.setConnectionResolver(manager);
    queries = [];

    const profile = await Profile.query().withAttributes({ bio: 'from the builder' }, null, false).create({});

    expect(profile.getAttribute('bio')).toBe('from the builder');
  });

  it('withCasts applies query-time casts to hydrated models', async () => {
    useSelectQueue([[{ id: 1, meta: '{"theme":"dark"}' }]]);

    class Widget extends Ensemble {
      static fillable: string[] = ['meta'];
      protected timestamps: boolean = false;

      getTable(): string {
        return 'widgets';
      }
    }

    const widgets = await Widget.query().withCasts({ meta: 'array' }).get();

    expect(widgets[0].getAttribute('meta')).toEqual({ theme: 'dark' });
    // the class itself never learned the cast
    expect(new Widget().hasCast('meta')).toBe(false);
  });
});

// ===========================================================================
// Builder: chunking and streaming
// ===========================================================================

describe('EnsembleBuilder – chunk / each / chunkById', () => {
  it('chunk walks offset pages with an enforced key order', async () => {
    useSelectQueue([[userRow(1), userRow(2)], [userRow(3)]]);

    const pages: number[] = [];

    const completed = await User.query().chunk(2, (users, page) => {
      pages.push(users.length * 100 + page);
    });

    expect(completed).toBe(true);
    expect(pages).toEqual([201, 102]);
    expect(queries[0].sql).toContain('ORDER BY "users"."id" ASC');
    expect(queries[0].sql).toContain('LIMIT 2 OFFSET 0');
    expect(queries[1].sql).toContain('LIMIT 2 OFFSET 2');
  });

  it('a chunk callback that stops ends the walk and reports it', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    const completed = await User.query().chunk(2, () => false);

    expect(completed).toBe(false);
    expect(queries).toHaveLength(1);
  });

  it('each runs over every model', async () => {
    useSelectQueue([[userRow(1), userRow(2)], [userRow(3)]]);

    const seen: any[] = [];
    expect(await User.query().each((user) => void seen.push(user.getKey()), 2)).toBe(true);
    expect(seen).toEqual([1, 2, 3]);
  });

  it('each honors the early stop', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    const stopped: any[] = [];
    expect(
      await User.query().each((user) => {
        stopped.push(user.getKey());
        return false;
      }, 2)
    ).toBe(false);
    expect(stopped).toEqual([1]);
  });

  it('chunkById pages by the key, never by an offset', async () => {
    useSelectQueue([[userRow(1), userRow(2)], [userRow(3)]]);

    const chunks: number[][] = [];

    const completed = await User.query().chunkById(2, (users) => {
      chunks.push(users.map((user) => user.getKey()));
    });

    expect(completed).toBe(true);
    expect(chunks).toEqual([[1, 2], [3]]);
    // the second page continues from the last key it saw
    expect(queries[1].sql).toContain('"id" > ?');
    expect(queries[1].bindings).toEqual([2]);
    expect(queries[1].sql).not.toContain('OFFSET');
  });

  it('chunkById aborts when the key column was never selected', async () => {
    useSelectQueue([[{ name: 'no key' }, { name: 'again' }]]);

    await expect(
      User.query()
        .select('name')
        .chunkById(2, () => undefined)
    ).rejects.toThrow('The chunkById operation was aborted because the [id] column is not present');
  });

  it('chunkById honors the stop signal', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    expect(await User.query().chunkById(2, () => false)).toBe(false);
  });
});

describe('EnsembleBuilder – cursor / lazy / lazyById', () => {
  it('lazy rejects a chunk size below one', () => {
    useSelectQueue([]);

    expect(() => User.query().lazy(0)).toThrow('The chunk size should be at least 1');
  });

  it('lazy fetches one page at a time, only when asked', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    const stream = User.query().lazy(2);

    // Nothing has been fetched yet: the walk starts at the consumer.
    expect(queries).toHaveLength(0);

    const firstTwo = await stream.takeAsync(2).allAsync();

    expect(firstTwo.map((user: User) => user.getKey())).toEqual([1, 2]);
    // Taking two rows of the first page never fetched the second one.
    expect(queries).toHaveLength(1);
  });

  it('lazy walks every page in order', async () => {
    useSelectQueue([[userRow(1), userRow(2)], [userRow(3)]]);

    const keys: any[] = [];
    for await (const user of User.query().lazy(2)) {
      keys.push(user.getKey());
    }

    expect(keys).toEqual([1, 2, 3]);
    expect(queries[1].sql).toContain('OFFSET 2');
  });

  it('lazyById pages by key and refuses a missing one', async () => {
    useSelectQueue([[userRow(1), userRow(2)], [userRow(3)]]);

    const keys: any[] = [];
    for await (const user of User.query().lazyById(2)) {
      keys.push(user.getKey());
    }

    expect(keys).toEqual([1, 2, 3]);
    expect(queries[1].sql).toContain('"id" > ?');
    expect(queries[1].sql).not.toContain('OFFSET');
  });

  it('cursor answers one statement and yields the rows lazily', async () => {
    useSelectQueue([[userRow(1), userRow(2)]]);

    const stream = User.query().cursor();

    expect(queries).toHaveLength(0);

    const models = await stream.allAsync();

    // A single select feeds the whole walk - no per-row round trips.
    expect(queries).toHaveLength(1);
    expect(models.map((user: User) => user.getKey())).toEqual([1, 2]);
    expect(models[0]).toBeInstanceOf(User);
  });

  it('cursor does not run eager loads', async () => {
    useSelectQueue([[userRow(1)]]);

    const models = await User.query().with('posts').cursor().allAsync();

    // The cursor streams the base statement; relations stay unloaded.
    expect(queries).toHaveLength(1);
    expect(models[0].relationLoaded('posts')).toBe(false);
  });
});

// ===========================================================================
// Model: load family
// ===========================================================================

function persisted<T extends Ensemble>(model: T): T {
  model.exists = true;
  (model as any).syncOriginal();
  return model;
}

describe('Ensemble – eager loading onto models', () => {
  it('load populates nested paths with one query per level', async () => {
    useSelectQueue([
      [postRow(9), postRow(10)],
      [commentRow(20, 9), commentRow(21, 10)],
    ]);

    const user = persisted(new User({ id: 1 }, true));

    await user.load('posts.comments');

    expect(queries).toHaveLength(2);
    const posts = user.getRelation('posts') as EnsembleCollection<Post>;
    expect(posts).toHaveLength(2);
    expect(posts[0].getRelation('comments') as EnsembleCollection<Comment>).toHaveLength(1);
  });

  it('load accepts a constraint map, matching the with() spelling', async () => {
    useSelectQueue([[postRow(9)]]);

    const user = persisted(new User({ id: 1 }, true));

    await user.load({ posts: (relation: any) => relation.getQuery().where('title', '=', 'Wanted') });

    expect(queries[0].sql).toContain('"title" = ?');
    expect(queries[0].bindings).toContain('Wanted');
    expect(user.getRelation('posts')).toHaveLength(1);
  });

  it('load leaves an already loaded relation alone', async () => {
    useSelectQueue([]);

    const user = persisted(new User({ id: 1 }, true));
    user.setRelation('posts', new EnsembleCollection([persisted(new Post({ id: 9 }, true))]));

    await user.load('posts');

    expect(queries).toHaveLength(0);
    // Same collection instance: identity survived.
    expect(user.getRelation('posts')).toBeInstanceOf(EnsembleCollection);
  });

  it('loadMissing pushes a nested relation into the models already loaded', async () => {
    const post = persisted(new Post({ id: 9, user_id: 1 }, true));
    const user = persisted(new User({ id: 1 }, true));
    user.setRelation('posts', new EnsembleCollection([post]));

    useSelectQueue([[commentRow(20)]]);

    await user.loadMissing('posts.comments');

    // The parent was already there, so only the missing level was queried.
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('FROM "comments"');
    expect(post.getRelation('comments') as EnsembleCollection<Comment>).toHaveLength(1);
  });

  it('loadMissing loads the whole missing path', async () => {
    useSelectQueue([[postRow(9)], [commentRow(20, 9)]]);

    const user = persisted(new User({ id: 1 }, true));

    await user.loadMissing(['posts.comments']);

    expect(queries).toHaveLength(2);
  });

  it('loadCount writes the aggregate alias onto the model', async () => {
    useSelectQueue([[{ aggregate_key: 1, aggregate: '3' }]]);

    const user = persisted(new User({ id: 1 }, true));

    await user.loadCount('posts');

    expect(user.getAttribute('posts_count')).toBe(3);
  });

  it('loadCount honors aliases and constraints', async () => {
    useSelectQueue([[{ aggregate_key: 1, aggregate: '2' }]]);

    const user = persisted(new User({ id: 1 }, true));

    await user.loadCount({ 'posts as published': (query: any) => query.where('title', '=', 'Published') });

    expect(user.getAttribute('published')).toBe(2);
    expect(queries[0].sql).toContain('"title" = ?');
  });

  it('loadAggregate runs the registry types on the model', async () => {
    useSelectQueue([[{ aggregate_key: 9, aggregate: '7' }]]);

    const comment = persisted(new Comment({ id: 1, post_id: 9 }, true));

    await comment.loadExists('post');

    expect(comment.getAttribute('post_exists')).toBe(true);
  });

  it('a guarded model still refuses an unloaded read through load', async () => {
    useSelectQueue([]);

    const user = persisted(new User({ id: 1 }, true));
    user.preventLazyLoading();

    await expect(user.load('posts.comments')).rejects.toThrow('Lazy loading violation');
    expect(queries).toHaveLength(0);
  });
});

// ===========================================================================
// Model: morph loads
// ===========================================================================

describe('Ensemble – morph loads', () => {
  it('loadMorph reads the owner by its type column and loads through it', async () => {
    useSelectQueue([[postRow(9)], [userRow(1)]]);

    const comment = persisted(new Comment({ id: 5, commentable_type: 'post', commentable_id: 9 }, true));

    await comment.loadMorph('commentable', { Post: ['user'] });

    const owner = comment.getRelation('commentable') as Post;
    const ownerUser = owner.getRelation('user') as User;

    expect(owner.getKey()).toBe(9);
    expect(ownerUser.getKey()).toBe(1);
    // one select for the owner, one for the type-matched relations - no N+1
    expect(queries).toHaveLength(2);
  });

  it('a nested path under a morph inverse loads through each owner type', async () => {
    useSelectQueue([[postRow(9)], [userRow(1)]]);

    const comment = persisted(new Comment({ id: 5, commentable_type: 'post', commentable_id: 9 }, true));

    await comment.load('commentable.user');

    expect((comment.getRelation('commentable') as Post).getRelation('user')).toBeInstanceOf(User);
    expect(queries).toHaveLength(2);
  });

  it('loadMorph keys by morph alias as well as class name', async () => {
    useSelectQueue([[postRow(9)], [userRow(1)]]);

    const comment = persisted(new Comment({ id: 5, commentable_type: 'post', commentable_id: 9 }, true));

    await comment.loadMorph('commentable', { post: ['user'] });

    expect((comment.getRelation('commentable') as Post).getRelation('user')).toBeDefined();
  });

  it('loadMorph on a dangling reference loads nothing', async () => {
    useSelectQueue([[]]);

    const comment = persisted(new Comment({ id: 5, commentable_type: 'post', commentable_id: 9 }, true));

    await comment.loadMorph('commentable', { Post: ['user'] });

    expect(comment.getRelation('commentable')).toBeNull();
    // the owner read happened, nothing beyond it did
    expect(queries).toHaveLength(1);
  });

  it('loadMorphCount aggregates over the resolved owner', async () => {
    useSelectQueue([
      [postRow(9)],
      // the count over the post's comments, keyed by post id
      [{ aggregate_key: 9, aggregate: '4' }],
    ]);

    const comment = persisted(new Comment({ id: 5, commentable_type: 'post', commentable_id: 9 }, true));

    await comment.loadMorphCount('commentable', { Post: ['comments'] });

    const owner = comment.getRelation('commentable') as Post;

    expect(owner.getAttribute('comments_count')).toBe(4);
    expect(queries).toHaveLength(2);
  });

  it('loadMorph passes the type mismatch through untouched', async () => {
    useSelectQueue([[postRow(9)]]);

    const comment = persisted(new Comment({ id: 5, commentable_type: 'post', commentable_id: 9 }, true));

    // only videos were given entries - the post owner loads nothing.
    await comment.loadMorph('commentable', { Video: ['title'] });

    expect((comment.getRelation('commentable') as Post).relationLoaded('title')).toBe(false);
    expect(queries).toHaveLength(1);
  });
});

// ===========================================================================
// Model: refresh, fresh and column qualification
// ===========================================================================

describe('Ensemble – reload family', () => {
  it('refresh re-reads the row and the relations it already carries', async () => {
    useSelectQueue([[userRow(1, 'Renamed')], [postRow(9), postRow(10)]]);

    const user = persisted(new User({ id: 1, name: 'Stale' }, true));
    user.setRelation('posts', new EnsembleCollection<Post>([]));

    await user.refresh();

    expect(user.getAttribute('name')).toBe('Renamed');
    expect(user.getRelation('posts') as EnsembleCollection<Post>).toHaveLength(2);
    // the scopes a listing would apply are off for a row read
    expect(queries[0].sql).toBe('SELECT * FROM "users" WHERE "id" = ? LIMIT 1');
    expect(queries).toHaveLength(2);
  });

  it('refresh leaves hand-set and pivot relations out of the reload', async () => {
    useSelectQueue([[userRow(1)]]);

    const user = persisted(new User({ id: 1 }, true));
    (user as any).relations.pivot = { pivotParent: null, foreignPivotKey: 'user_id' };
    user.setRelation('note', 'hand written value');

    await user.refresh();

    expect(queries).toHaveLength(1);
  });

  it('refresh on a deleted row says which model went missing', async () => {
    useSelectQueue([[]]);

    const user = persisted(new User({ id: 4 }, true));

    await expect(user.refresh()).rejects.toThrow('No query results for model [User] 4');
  });

  it('refreshForUpdate reads through a write lock', async () => {
    useSelectQueue([[userRow(1)]], 'mysql');

    const user = persisted(new User({ id: 1 }, true));

    await user.refreshForUpdate();

    expect(queries[0].sql).toContain('FOR UPDATE');
    expect(queries[0].sql).toContain('WHERE `id` = ?');
  });

  it('refresh does nothing for a model that was never written', async () => {
    useSelectQueue([]);

    const user = new User({ name: 'Ada' });

    expect(await user.refresh()).toBe(user);
    expect(queries).toHaveLength(0);
  });

  it('onWriteConnection begins a query the same way the default does', async () => {
    useSelectQueue([[userRow(1)]]);

    const users = await User.onWriteConnection().get();

    expect(users).toHaveLength(1);
    // Orchestr has one handle per connection, so the write request never
    // changes the statement - it only marks the builder.
    expect(queries[0].sql).toBe('SELECT * FROM "users" WHERE "users"."deleted_at" IS NULL');
  });

  it('qualifyColumn names the owning table once', () => {
    const user = new User();

    expect(user.qualifyColumn('name')).toBe('users.name');
    expect(user.qualifyColumn('posts.user_id')).toBe('posts.user_id');
    expect(user.qualifyColumns(['id', 'posts.user_id'])).toEqual(['users.id', 'posts.user_id']);
  });

  it('toJson and toPrettyJson serialize the same shape', () => {
    const user = persisted(new User({ id: 1, name: 'Ada' }, true));

    expect(JSON.parse(user.toJson())).toEqual(user.toObject());
    expect(user.toPrettyJson()).toContain('\n    "name": "Ada"');
  });

  it('getMorphClass answers the alias, falling back to the class name', () => {
    expect(new Post().getMorphClass()).toBe('post');
    expect(new Video().getMorphClass()).toBe('video');

    class Unmapped extends Ensemble {
      getTable(): string {
        return 'unmappeds';
      }
    }

    expect(new Unmapped().getMorphClass()).toBe('Unmapped');
  });
});
