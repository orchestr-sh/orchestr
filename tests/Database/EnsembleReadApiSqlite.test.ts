/**
 * Ensemble reads and eager loading against a real SQLite database
 *
 * The recording-adapter suite pins the statements; this one proves the
 * behaviour the ticket promises: streaming walks that never fetch more than
 * they hand over, `chunkById` staying exact while rows are written underneath
 * it, `load`/`loadMorph` populating relations without N+1 queries, and scopes
 * deciding what an eager load can see.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { MorphMap } from '@/Database/Ensemble/Relations/MorphMap';
import { WITH_BETTER_SQLITE } from './support';

const SCHEMA = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT,
    email TEXT,
    deleted_at TEXT
  );
  CREATE TABLE posts (
    id INTEGER PRIMARY KEY,
    user_id INTEGER,
    title TEXT,
    views INTEGER DEFAULT 0,
    deleted_at TEXT
  );
  CREATE TABLE comments (
    id INTEGER PRIMARY KEY,
    post_id INTEGER,
    body TEXT,
    votes TEXT,
    commentable_id INTEGER,
    commentable_type TEXT
  );
  CREATE TABLE videos (
    id INTEGER PRIMARY KEY,
    title TEXT
  );
`;

class User extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['id', 'name', 'email'];

  getTable(): string {
    return 'users';
  }

  posts() {
    return this.hasMany(Post, 'user_id');
  }
}

class Post extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['id', 'user_id', 'title', 'views'];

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
  static fillable: string[] = ['id', 'post_id', 'body', 'votes', 'commentable_id', 'commentable_type'];
  protected casts: Record<string, any> = { votes: 'int' };

  getTable(): string {
    return 'comments';
  }

  commentable() {
    return this.morphTo('commentable');
  }
}

class Video extends Ensemble {
  static fillable: string[] = ['id', 'title'];

  getTable(): string {
    return 'videos';
  }

  comments() {
    return this.morphMany(Comment, 'commentable');
  }
}

let adapter: DrizzleAdapter;
let selects: number;

async function run(sql: string, bindings: any[] = []): Promise<void> {
  await adapter.query(sql, bindings);
}

async function insert(table: string, values: Record<string, any>): Promise<void> {
  const columns = Object.keys(values);
  const placeholders = columns.map(() => '?').join(', ');

  await run(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
    columns.map((column) => values[column])
  );
}

async function count(table: string): Promise<number> {
  const rows = await adapter.select<{ count: number }>(`SELECT COUNT(*) as count FROM ${table}`);

  return rows[0].count;
}

/** Seed three users (101-103) and posts 1-6 owned round-robin, 10 views each. */
async function seed(): Promise<void> {
  for (const id of [101, 102, 103]) {
    await insert('users', { id, name: `User ${id}`, email: `u${id}@example.com` });
  }

  for (const id of [1, 2, 3, 4, 5, 6]) {
    await insert('posts', { id, user_id: 100 + (id % 3) + 1, title: `Post ${id}`, views: id * 10 });
  }
}

describe.skipIf(!WITH_BETTER_SQLITE)('Ensemble reads (better-sqlite3)', () => {
  beforeEach(async () => {
    adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
    await adapter.connect();

    for (const statement of SCHEMA.split(';').filter((statement) => statement.trim() !== '')) {
      await adapter.query(statement);
    }

    const manager = new DatabaseManager({
      default: 'main',
      connections: { main: { adapter: 'drizzle', driver: 'better-sqlite3', database: ':memory:' } },
    });
    manager.registerAdapter('drizzle', () => adapter);
    Ensemble.setConnectionResolver(manager);

    MorphMap.set({ post: Post, video: Video });

    // Count selects so "without N+1 queries" is an assertion, not an adjective.
    selects = 0;
    const select = adapter.select.bind(adapter) as (...args: any[]) => Promise<any>;
    adapter.select = ((...args: any[]) => {
      selects++;
      return select(...args);
    }) as typeof adapter.select;
  });

  afterEach(async () => {
    await adapter.disconnect();
    User.forgetObservers();
    MorphMap.clear();
  });

  // -------------------------------------------------------------------------
  // The find family
  // -------------------------------------------------------------------------

  it('findMany / findOrFail / findOr agree with the rows actually present', async () => {
    await seed();

    expect(await User.query().findMany([101, 103])).toHaveLength(2);
    expect(await User.query().findMany([])).toHaveLength(0);

    await expect(User.query().findOrFail(999)).rejects.toThrow('No query results for model [User] 999');
    await expect(User.query().findOrFail([101, 999])).rejects.toThrow('999');

    const fallback = await User.query().findOr(999, () => 'none');
    expect(fallback).toBe('none');

    expect(((await User.query().find([101, 102])) as User[]).map((u) => u.getKey())).toEqual([101, 102]);
  });

  it('the firstOr family answers from the table or complains', async () => {
    await seed();

    expect(
      (
        (await User.query()
          .where('id', '=', 102)
          .firstOr(() => null)) as User
      ).getKey()
    ).toBe(102);
    expect(
      await User.query()
        .where('id', '=', 999)
        .firstOr(() => 'gone')
    ).toBe('gone');
    await expect(User.query().where('id', '=', 999).firstOrFail()).rejects.toThrow('No query results');

    expect(await User.query().where('id', '=', 101).soleValue('name')).toBe('User 101');
    await expect(User.query().soleValue('name')).rejects.toThrow('more than one result');

    expect(await User.query().where('id', '=', 101).valueOrFail('email')).toBe('u101@example.com');
    await expect(User.query().where('id', '=', 999).valueOrFail('email')).rejects.toThrow('No query results');
  });

  it('pluck reads columns off the base query, casts included', async () => {
    await seed();
    await insert('comments', { id: 1, post_id: 2, body: 'x', votes: '7' });

    const keyed = (await User.query().orderBy('id').pluck('name', 'id')) as Record<string, any>;
    expect(keyed[101]).toBe('User 101');

    // The cast turns the stored text into a number the way getAttribute would.
    expect(await Comment.query().pluck('votes')).toEqual([7]);

    expect(await User.query().orderBy('id').modelKeys()).toEqual([101, 102, 103]);
  });

  it('toBase answers with rows, getModels without eager loads', async () => {
    await seed();

    const rows = await User.query().orderBy('id').toBase().get();
    expect(rows[0]).not.toBeInstanceOf(User);

    const models = await User.query().orderBy('id').getModels();
    expect(models[0]).toBeInstanceOf(User);

    selects = 0;
    await User.query().with('posts').getModels();
    expect(selects).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Chunking and streaming
  // -------------------------------------------------------------------------

  it('chunk walks every row exactly once in key order', async () => {
    await seed();

    const ids: number[] = [];
    const completed = await Post.query().chunk(2, (posts) => {
      ids.push(...posts.map((post) => post.getKey()));
    });

    expect(completed).toBe(true);
    expect(ids).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('chunkById pages by key and stays exact under concurrent inserts', async () => {
    await seed();

    const ids: number[] = [];
    let disturbed = false;

    const completed = await Post.query().chunkById(2, async (posts) => {
      ids.push(...posts.map((post) => post.getKey()));

      if (!disturbed) {
        disturbed = true;
        // Mid-walk: write one row behind the cursor and one ahead of it.
        await insert('posts', { id: 0, user_id: 101, title: 'Behind' });
        await insert('posts', { id: 99, user_id: 101, title: 'Ahead' });
      }
    });

    expect(completed).toBe(true);
    // The rows that existed up front are each seen exactly once - offset
    // paging would have shifted the window and lost or repeated some.
    expect(ids.filter((id) => id >= 1 && id <= 6)).toEqual([1, 2, 3, 4, 5, 6]);
    // The row written behind the cursor never surfaces; the one written
    // ahead joins the walk once, at its own place in the key order.
    expect(ids).not.toContain(0);
    expect(ids).toContain(99);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('chunk and chunkById honor the stop signal', async () => {
    await seed();

    expect(await Post.query().chunk(2, () => false)).toBe(false);
    expect(await Post.query().chunkById(2, () => false)).toBe(false);
    expect(await Post.query().each(() => false)).toBe(false);
  });

  it('lazy fetches one page per pull, never the whole table', async () => {
    await seed();

    const stream = Post.query().lazy(2);

    const firstTwo = await stream.takeAsync(2).allAsync();
    expect(firstTwo.map((post: Post) => post.getKey())).toEqual([1, 2]);
    // Two rows out of six cost exactly one select.
    expect(selects).toBe(1);

    selects = 0;
    const all: number[] = [];
    for await (const post of Post.query().lazy(4)) {
      all.push(post.getKey());
    }
    expect(all).toEqual([1, 2, 3, 4, 5, 6]);
    expect(selects).toBe(2);
  });

  it('lazyById streams by keyset and keeps eager loads per page', async () => {
    await seed();
    await insert('comments', { id: 1, post_id: 1, body: 'one', votes: '1' });
    await insert('comments', { id: 2, post_id: 2, body: 'two', votes: '2' });

    const keys: string[] = [];
    for await (const user of User.query().lazyById(2)) {
      keys.push(String(user.getKey()));
    }
    expect(keys).toEqual(['101', '102', '103']);

    selects = 0;
    const commentCounts: number[] = [];
    for await (const post of Post.query().with('comments').lazyById(2)) {
      const comments = post.getRelation('comments') as EnsembleCollection<Comment>;
      commentCounts.push(comments.length);
    }
    // Three pages of two posts plus the empty fourth page, and one comments
    // eager load per page with rows - never one per post.
    expect(selects).toBe(7);
    expect(commentCounts).toEqual([1, 1, 0, 0, 0, 0]);
  });

  it('cursor answers one statement in key order', async () => {
    await seed();

    const before = selects;
    const ids: number[] = [];
    for await (const post of Post.query().cursor()) {
      ids.push(post.getKey());
    }

    expect(ids).toEqual([1, 2, 3, 4, 5, 6]);
    expect(selects - before).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Loading relations onto models
  // -------------------------------------------------------------------------

  it('load populates nested paths without N+1 queries', async () => {
    await seed();
    // user 101 owns posts 3 and 6
    await insert('comments', { id: 1, post_id: 3, body: 'Nice', votes: '3' });
    await insert('comments', { id: 2, post_id: 6, body: 'Kind', votes: '4' });

    const user = (await User.find(101)) as User;

    selects = 0;
    await user.load('posts.comments');

    // one select for the posts, one grouped select for all their comments
    expect(selects).toBe(2);
    const posts = user.getRelation('posts') as EnsembleCollection<Post>;
    expect((posts[0].getRelation('comments') as EnsembleCollection<Comment>)[0].getAttribute('body')).toBe('Nice');
  });

  it('loadMissing re-queries only the missing level', async () => {
    await seed();
    await insert('comments', { id: 1, post_id: 3, body: 'Nice', votes: '3' });

    const user = (await User.query().with('posts').where('id', '=', 101).first()) as User;
    const loadedPosts = user.getRelation('posts');

    selects = 0;
    await user.loadMissing('posts.comments');

    expect(selects).toBe(1);
    // The parents the walk already had are the parents that moved on.
    expect(user.getRelation('posts')).toBe(loadedPosts);
  });

  it('load agrees with with() on constraint callbacks and identity', async () => {
    await seed();

    const user = (await User.find(102)) as User;

    selects = 0;
    await user.load({ posts: (relation: any) => relation.getQuery().where('posts.views', '>', 30) });

    expect(selects).toBe(1);
    // user 102 owns posts 1 (10 views) and 4 (40 views)
    expect((user.getRelation('posts') as EnsembleCollection<Post>).map((post) => post.getKey())).toEqual([4]);
  });

  it('loadCount and loadExists land their aliases on the model', async () => {
    await seed();
    await insert('comments', { id: 1, post_id: 1, body: 'a', votes: '3' });
    await insert('comments', { id: 2, post_id: 1, body: 'b', votes: '5' });
    await insert('comments', { id: 3, post_id: 3, body: 'c', votes: '1' });

    const postOne = (await Post.find(1)) as Post;
    const postFour = (await Post.find(4)) as Post;

    selects = 0;
    await postOne.loadCount('comments');
    await postOne.loadCount({ comments: 'total_thoughts' });
    await postOne.loadSum('comments', 'votes');
    await postOne.loadExists('comments');

    // One query per aggregate, regardless of how many posts are involved.
    expect(selects).toBe(4);
    expect(postOne.getAttribute('comments_count')).toBe(2);
    expect(postOne.getAttribute('total_thoughts')).toBe(2);
    expect(postOne.getAttribute('comments_sum_votes')).toBe(8);
    expect(postOne.getAttribute('comments_exists')).toBe(true);

    await postFour.loadCount('comments');

    // A post with no comments still gets the empty value, not a gap.
    expect(postFour.getAttribute('comments_count')).toBe(0);
  });

  it('loadMorph walks the type column into per-owner relations', async () => {
    await seed();
    await insert('videos', { id: 50, title: 'Launch' });
    await insert('comments', {
      id: 1,
      post_id: 1,
      body: 'on a post',
      votes: '1',
      commentable_id: 1,
      commentable_type: 'post',
    });
    await insert('comments', {
      id: 2,
      post_id: 1,
      body: 'on a video',
      votes: '1',
      commentable_id: 50,
      commentable_type: 'video',
    });

    const postComment = (await Comment.find(1)) as Comment;
    const videoComment = (await Comment.find(2)) as Comment;

    selects = 0;
    await postComment.loadMorph('commentable', { Post: ['user'] });
    await videoComment.loadMorph('commentable', { Video: ['comments'] });

    const owner = postComment.getRelation('commentable') as Post;
    expect(owner).toBeInstanceOf(Post);
    expect((owner.getRelation('user') as User).getKey()).toBe(102);

    const video = videoComment.getRelation('commentable') as Video;
    expect(video).toBeInstanceOf(Video);
    expect(video.getRelation('comments') as EnsembleCollection<Comment>).toHaveLength(1);

    // owner + type-matched load per comment: four selects for two comments
    expect(selects).toBe(4);
  });

  it('loadMorphCount aggregates through the resolved owner', async () => {
    await seed();
    await insert('videos', { id: 50, title: 'Launch' });
    await insert('comments', {
      id: 1,
      post_id: 1,
      body: 'a',
      votes: '1',
      commentable_id: 50,
      commentable_type: 'video',
    });
    await insert('comments', {
      id: 2,
      post_id: 1,
      body: 'b',
      votes: '1',
      commentable_id: 50,
      commentable_type: 'video',
    });

    const comment = (await Comment.find(1)) as Comment;

    await comment.loadMorphCount('commentable', { Video: ['comments'] });

    expect((comment.getRelation('commentable') as Video).getAttribute('comments_count')).toBe(2);
  });

  // -------------------------------------------------------------------------
  // Eager loads, scopes, and trashed rows
  // -------------------------------------------------------------------------

  it('eager loads honor the soft-delete scope unless lifted', async () => {
    await seed();

    // user 102 owns posts 1 and 4; trash post 1 first
    await run("UPDATE posts SET deleted_at = '2026-12-01 10:00:00' WHERE id = 1");

    const user = (await User.find(102)) as User;

    await user.load('posts');
    expect((user.getRelation('posts') as EnsembleCollection<Post>).map((post) => post.getKey())).toEqual([4]);

    // The lifted read sees it again - through the same eager machinery.
    const trashed = await User.query().withTrashedRelations().with('posts').where('id', '=', 102).first();
    expect((trashed!.getRelation('posts') as EnsembleCollection<Post>).map((post) => post.getKey())).toEqual([1, 4]);
  });

  it('withOnly and without change only the eager loads', async () => {
    await seed();
    await insert('comments', { id: 1, post_id: 1, body: 'x', votes: '1' });

    const builder = User.query().where('users.id', '=', 101).with(['posts', 'profile']);

    builder.withOnly(['posts']);

    const users = await builder.get();

    expect(Object.keys(users[0].getRelations())).toEqual(['posts']);
    expect(users).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // Reload family and serialization
  // -------------------------------------------------------------------------

  it('refresh picks up the row a second writer changed', async () => {
    await seed();

    const user = (await User.find(101)) as User;

    await run('UPDATE users SET name = ? WHERE id = ?', ['Renamed', 101]);

    await user.refresh();

    expect(user.getAttribute('name')).toBe('Renamed');
    expect(user.isClean()).toBe(true);
  });

  it('refreshForUpdate reads back through a lock-capable query', async () => {
    await seed();

    const user = (await User.find(101)) as User;

    await run('UPDATE users SET name = ? WHERE id = ?', ['Locked', 101]);

    // SQLite compiles no lock clause; the read still refreshes exactly.
    await user.refreshForUpdate();

    expect(user.getAttribute('name')).toBe('Locked');
  });

  it('onWriteConnection begins a query that reads the table', async () => {
    await seed();

    const users = await User.onWriteConnection().orderBy('id').get();

    expect(users).toHaveLength(3);
  });

  it('withAttributes and withCasts shape the hydrated models', async () => {
    await seed();
    await run('ALTER TABLE posts ADD COLUMN payload TEXT');
    await run('UPDATE posts SET payload = ? WHERE id = 1', ['{"pinned":true}']);

    const pinned = await Post.query().withCasts({ payload: 'array' }).where('id', '=', 1).first();
    expect(pinned!.getAttribute('payload')).toEqual({ pinned: true });

    const stamped = await Post.query()
      .withAttributes({ section: 'news' }, undefined, false)
      .where('id', '=', 2)
      .first();
    expect(stamped!.getAttribute('section')).toBe('news');
  });

  it('model.toBase skips the model pipeline entirely', async () => {
    await seed();

    const rows = await User.query().toBase().get();

    expect(rows).toHaveLength(3);
    expect(rows[0]).not.toBeInstanceOf(User);
  });

  it('toJson round-trips the serialized model', async () => {
    await seed();

    const user = (await User.find(101)) as User;

    const parsed = JSON.parse(user.toJson());
    expect(parsed.id).toBe(101);
    expect(parsed.name).toBe('User 101');

    expect(user.toPrettyJson()).toContain('\n  ');
  });

  it('all and the static reads still agree with the table', async () => {
    await seed();

    expect(await User.all()).toHaveLength(3);
    expect((await User.findOrFail(102)).getAttribute('name')).toBe('User 102');
    expect(await User.findMany([101, 102])).toHaveLength(2);
    await expect(User.findOrFail(7)).rejects.toThrow('No query results for model [User] 7');
  });
});
