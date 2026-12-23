/**
 * Advanced Ensemble relations against a real SQLite database
 *
 * Covers the behaviour the ticket promises: one-of-many relations (`latestOfMany`,
 * `oldestOfMany`, `ofMany` with a constraint, and the generic `one()`/`limit()`
 * variants) return exactly the winner per parent both directly and when eager
 * loaded - including nested eager loads, soft deletes, and morph variants -
 * `withDefault` hands back an unsaved model where the relation is missing without
 * ever writing one, and `chaperone()` touches the owner on save and cleans the
 * child's reference on delete through plain query-level writes.
 *
 * better-sqlite3 is an optional dependency (and needs a native build), so the
 * integration suite only runs when the driver is actually installed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { ChaperoneRegistry } from '@/Database/Ensemble/Relations/Concerns/ChaperonesInverse';
import { MorphMap } from '@/Database/Ensemble/Relations/MorphMap';
import { hasBetterSqlite } from './support';

const WITH_BETTER_SQLITE = await hasBetterSqlite();

const SCHEMA = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    created_at TEXT,
    updated_at TEXT,
    deleted_at TEXT
  );
  CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    title TEXT,
    views INTEGER,
    published_at TEXT,
    created_at TEXT,
    updated_at TEXT,
    deleted_at TEXT
  );
  CREATE TABLE comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER,
    imageable_id INTEGER,
    imageable_type TEXT,
    approved INTEGER,
    votes INTEGER,
    body TEXT,
    created_at TEXT,
    updated_at TEXT,
    deleted_at TEXT
  );
  CREATE TABLE profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    bio TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    imageable_id INTEGER,
    imageable_type TEXT,
    size INTEGER,
    created_at TEXT,
    updated_at TEXT,
    deleted_at TEXT
  );
`;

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

  biggestPost() {
    return this.hasOne(Post, 'user_id').ofMany('views', 'max');
  }

  topUnderCap() {
    return this.hasOne(Post, 'user_id').ofMany('views', 'max', (query: any) => query.where('views', '<', 100));
  }

  firstPost() {
    return this.hasOne(Post, 'user_id').one();
  }

  limitedPosts() {
    return this.hasMany(Post, 'user_id').limit(2);
  }

  latestPostWithDefault() {
    return this.hasOne(Post, 'user_id').latestOfMany('created_at').withDefault({ title: 'Draft' });
  }

  profile() {
    return this.hasOne(Profile, 'user_id');
  }

  profileWithDefault() {
    return this.hasOne(Profile, 'user_id').withDefault({ bio: 'No bio yet.' });
  }

  defaultLatestPost() {
    return this.hasOne(Post, 'user_id').withDefaultOneOfMany({ title: 'Untitled' });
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

  comments() {
    return this.hasMany(Comment, 'post_id');
  }

  latestComment() {
    return this.hasOne(Comment, 'post_id').latestOfMany('created_at');
  }

  approvedLatest() {
    return this.hasOne(Comment, 'post_id').ofMany('created_at', 'max', (query: any) =>
      query.where('approved', '=', true)
    );
  }

  latestImage() {
    return this.morphOne(Image, 'imageable').latestOfMany('created_at');
  }

  user() {
    return this.belongsTo(User, 'user_id');
  }

  chaperonedUser() {
    return this.belongsTo(User, 'user_id', undefined, 'chaperonedUser').chaperone();
  }

  images() {
    return this.morphMany(Image, 'imageable');
  }
}

class Comment extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['post_id', 'imageable_id', 'imageable_type', 'approved', 'votes', 'body'];

  getTable(): string {
    return 'comments';
  }

  post() {
    return this.belongsTo(Post, 'post_id');
  }

  chaperonedPost() {
    return this.belongsTo(Post, 'post_id', undefined, 'chaperonedPost').chaperone();
  }

  stampedPost() {
    return this.belongsTo(Post, 'post_id', undefined, 'stampedPost').chaperone(['published_at']);
  }

  chaperonedDefaultPost() {
    return this.belongsTo(Post, 'post_id', undefined, 'chaperonedDefaultPost').chaperoneWithDefault({
      title: 'Ghost post',
    });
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
  static softDeletes = true;
  static fillable: string[] = ['imageable_id', 'imageable_type', 'size'];

  getTable(): string {
    return 'images';
  }

  imageable() {
    return this.morphTo('imageable');
  }
}

describe.skipIf(!WITH_BETTER_SQLITE)('Ensemble advanced relations (better-sqlite3)', () => {
  let adapter: DrizzleAdapter;
  let statements: string[];
  let updates: string[];
  let inserts: string[];

  beforeEach(async () => {
    adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
    await adapter.connect();

    for (const statement of SCHEMA.split(';').filter((s) => s.trim() !== '')) {
      await adapter.query(statement);
    }

    const manager = new DatabaseManager({
      default: 'main',
      connections: {
        main: { adapter: 'drizzle', driver: 'better-sqlite3', database: ':memory:' },
      },
    });
    manager.registerAdapter('drizzle', () => adapter);
    Ensemble.setConnectionResolver(manager);
    MorphMap.set({ post: Post, user: User, image: Image });

    statements = [];
    updates = [];
    inserts = [];
    const select = adapter.select.bind(adapter);
    adapter.select = ((sql: string, bindings?: any[]) => {
      statements.push(sql);
      return select(sql, bindings);
    }) as typeof adapter.select;
    const update = adapter.update.bind(adapter);
    adapter.update = ((sql: string, bindings?: any[]) => {
      updates.push(sql);
      return update(sql, bindings);
    }) as typeof adapter.update;
    const adapterInsert = adapter.insert.bind(adapter);
    adapter.insert = ((sql: string, bindings?: any[]) => {
      inserts.push(sql);
      return adapterInsert(sql, bindings);
    }) as typeof adapter.insert;
  });

  afterEach(async () => {
    ChaperoneRegistry.clear();
    MorphMap.clear();
    await adapter.disconnect();
  });

  /**
   * Raw insert so timestamps and ties are exact rather than wall-clock
   */
  async function insert(table: string, values: Record<string, any>): Promise<void> {
    const columns = Object.keys(values);
    await adapter.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      Object.values(values)
    );
  }

  const title = (post: Post | null) => (post === null ? null : post.getAttribute('title'));

  /**
   * Ada with three posts: old (views 10, oldest), newest-tie A and newest-tie B
   * (both `2024-03-01`, B inserted last so it has the higher id, views 30/500)
   */
  async function seededUser(name = 'Ada'): Promise<User> {
    const user = await User.create({ name });

    await insert('posts', {
      user_id: user.getKey(),
      title: 'Old',
      views: 10,
      created_at: '2024-01-01 10:00:00',
      updated_at: '2024-01-01 10:00:00',
    });
    await insert('posts', {
      user_id: user.getKey(),
      title: 'Newest A',
      views: 30,
      created_at: '2024-03-01 10:00:00',
      updated_at: '2024-03-01 10:00:00',
    });
    await insert('posts', {
      user_id: user.getKey(),
      title: 'Newest B',
      views: 500,
      created_at: '2024-03-01 10:00:00',
      updated_at: '2024-03-01 10:00:00',
    });

    return user;
  }

  // -------------------------------------------------------------------------
  // One of many: direct access
  // -------------------------------------------------------------------------

  it('returns exactly the newest related row per parent directly', async () => {
    const ada = await seededUser('Ada');
    const grace = await User.create({ name: 'Grace' });
    await insert('posts', {
      user_id: grace.getKey(),
      title: 'Only',
      views: 1,
      created_at: '2024-02-02 08:00:00',
      updated_at: '2024-02-02 08:00:00',
    });

    // The two March posts tie on created_at: the higher primary key wins.
    expect(title(await ada.latestPost().getResults())).toBe('Newest B');
    expect(title(await grace.latestPost().getResults())).toBe('Only');
  });

  it('returns the oldest row and breaks ties on the oldest key', async () => {
    const ada = await seededUser();

    expect(title(await ada.oldestPost().getResults())).toBe('Old');
  });

  it('respects the aggregate and constraint of ofMany and breaks ties by key', async () => {
    const ada = await seededUser();

    // Biggest by views: the 500-view post is also the newest tie.
    expect(title(await ada.biggestPost().getResults())).toBe('Newest B');

    // The 500-view row fails the `views < 100` constraint, so the winner of the
    // remaining rows is picked among them: the 30-view tie goes to the higher id.
    expect(title(await ada.topUnderCap().getResults())).toBe('Newest A');
  });

  it('offers generic one() and limit() variants', async () => {
    const ada = await seededUser();

    // one(): first row per parent by primary key, no aggregate named.
    expect(title(await ada.firstPost().getResults())).toBe('Old');

    // limit(): two rows of each parent's group, oldest keys first.
    const limited = await ada.limitedPosts().getResults();
    expect(limited.map((post) => post.getAttribute('title'))).toEqual(['Old', 'Newest A']);
  });

  it('reads null for parents without rows and for unsaved parents', async () => {
    const lonely = await User.create({ name: 'Lonely' });
    expect(await lonely.latestPost().getResults()).toBeNull();
    expect(await new User({ name: 'Fresh' }).latestPost().getResults()).toBeNull();
  });

  it('applies the default when the winner is missing but not when it exists', async () => {
    const ada = await seededUser();
    const lonely = await User.create({ name: 'Lonely' });

    const present = await ada.latestPostWithDefault().getResults();
    expect(present?.getAttribute('title')).toBe('Newest B');
    expect(present?.exists).toBe(true);

    const absent = await lonely.latestPostWithDefault().getResults();
    expect(absent?.getAttribute('title')).toBe('Draft');
    expect(absent?.getAttribute('user_id')).toBe(lonely.getKey());
    expect(absent?.exists).toBe(false);

    // withDefaultOneOfMany ranks by updated_at (no variant chosen explicitly).
    expect(title(await lonely.defaultLatestPost().getResults())).toBe('Untitled');
    expect(title(await ada.defaultLatestPost().getResults())).toBe('Newest B');
  });

  // -------------------------------------------------------------------------
  // One of many: eager loading
  // -------------------------------------------------------------------------

  it('eager loads winners for every parent in one statement', async () => {
    const ada = await seededUser('Ada');
    void ada;
    const grace = await User.create({ name: 'Grace' });
    await insert('posts', {
      user_id: grace.getKey(),
      title: 'Only',
      views: 1,
      created_at: '2024-02-02 08:00:00',
      updated_at: '2024-02-02 08:00:00',
    });

    statements.length = 0;

    const users = await User.query().orderBy('id').with(['latestPost', 'oldestPost', 'biggestPost']).get();

    // One select for the users plus one per eager relation: no N+1.
    expect(statements).toHaveLength(4);
    expect(users.map((user) => title(user.getRelation('latestPost')))).toEqual(['Newest B', 'Only']);
    expect(users.map((user) => title(user.getRelation('oldestPost')))).toEqual(['Old', 'Only']);
    expect(users.map((user) => title(user.getRelation('biggestPost')))).toEqual(['Newest B', 'Only']);
  });

  it('gives different parents different winners and constrains the winner set', async () => {
    const ada = await seededUser('Ada');
    const grace = await seededUser('Grace');

    const posts = await ada.posts().getResults();
    const gracePosts = await grace.posts().getResults();

    await insert('comments', {
      post_id: posts[0].getKey(),
      approved: 1,
      body: 'old-approved',
      created_at: '2024-01-02 09:00:00',
      updated_at: '2024-01-02 09:00:00',
    });
    await insert('comments', {
      post_id: posts[0].getKey(),
      approved: 0,
      body: 'newer-unapproved',
      created_at: '2024-05-01 09:00:00',
      updated_at: '2024-05-01 09:00:00',
    });
    await insert('comments', {
      post_id: gracePosts[0].getKey(),
      approved: 1,
      body: 'grace-approved',
      created_at: '2024-03-03 09:00:00',
      updated_at: '2024-03-03 09:00:00',
    });
    await insert('comments', {
      post_id: gracePosts[0].getKey(),
      approved: 1,
      body: 'grace-newer-approved',
      created_at: '2024-04-04 09:00:00',
      updated_at: '2024-04-04 09:00:00',
    });

    // Direct: the constrained winner skips the unapproved newest comment.
    expect((await posts[0].approvedLatest().getResults())?.getAttribute('body')).toBe('old-approved');

    // Eager: the same winners for every parent in one statement - post 1 has an
    // older approved comment (its newest is unapproved), Grace's first post has
    // the newest of two approved ones, and the commentless posts have neither.
    const loadedPosts = await Post.query().orderBy('id').with('approvedLatest').get();

    expect(loadedPosts.map((post) => post.getRelation('approvedLatest')?.getAttribute('body') ?? null)).toEqual([
      'old-approved',
      null,
      null,
      'grace-newer-approved',
      null,
      null,
    ]);
  });

  it('eager loads through nested paths from the winners', async () => {
    const ada = await seededUser();
    const posts = await ada.posts().getResults();
    const winner = posts[2]; // Newest B

    await insert('comments', {
      post_id: winner.getKey(),
      approved: 1,
      body: 'on-winner',
      created_at: '2024-06-01 09:00:00',
      updated_at: '2024-06-01 09:00:00',
    });
    await insert('comments', {
      post_id: posts[0].getKey(),
      approved: 1,
      body: 'on-loser',
      created_at: '2024-06-01 09:00:00',
      updated_at: '2024-06-01 09:00:00',
    });

    statements.length = 0;

    const [user] = await User.query().with('latestPost.comments').get();

    // users, latestPost, then the nested comments - three statements total.
    expect(statements).toHaveLength(3);
    expect(user.getRelation('latestPost')).toBeInstanceOf(Post);
    expect(
      user
        .getRelation('latestPost')
        .getRelation('comments')
        .map((c: Comment) => c.getAttribute('body'))
    ).toEqual(['on-winner']);
  });

  it('loads a one-of-many relation nested beneath a has-many eager load', async () => {
    const ada = await seededUser();
    const posts = await ada.posts().getResults();

    await insert('comments', {
      post_id: posts[0].getKey(),
      approved: 1,
      body: 'early',
      created_at: '2024-01-05 09:00:00',
      updated_at: '2024-01-05 09:00:00',
    });
    await insert('comments', {
      post_id: posts[0].getKey(),
      approved: 1,
      body: 'late',
      created_at: '2024-02-05 09:00:00',
      updated_at: '2024-02-05 09:00:00',
    });

    statements.length = 0;

    const users = await User.query().with('posts.latestComment').get();

    // users, posts, and one ranked-comment query for every post at once.
    expect(statements).toHaveLength(3);

    const loadedPosts = users[0].getRelation('posts');
    const winner = loadedPosts[0].getRelation('latestComment');
    expect(winner.getAttribute('body')).toBe('late');
    expect(loadedPosts[1].getRelation('latestComment')).toBeNull();
  });

  it('excludes soft-deleted rows from the winner and honours trashed relations', async () => {
    const ada = await seededUser();
    const posts = await ada.posts().getResults();
    await posts[2].delete(); // soft-delete the current winner (Newest B)

    expect(title(await ada.latestPost().getResults())).toBe('Newest A');
    expect(title((await User.query().first())?.getRelation('latestPost') ?? null)).toBeNull();

    const eager = await User.query().with('latestPost').get();
    expect(title(eager[0].getRelation('latestPost'))).toBe('Newest A');

    // Trashed relations rank trashed candidates too.
    const trashed = await User.query().withTrashedRelations().with('latestPost').get();
    expect(title(trashed[0].getRelation('latestPost'))).toBe('Newest B');
  });

  it('partitions morph one-of-many by type so kinds never collide', async () => {
    const post = await Post.create({ title: 'Hello', views: 1 });
    const user = await User.create({ name: 'Ada' });

    // Both rows may carry the same numeric key; the type column keeps groups apart.
    for (const [owner, kind] of [
      [post, 'post'],
      [user, 'user'],
    ] as const) {
      await insert('images', {
        imageable_id: owner.getKey(),
        imageable_type: kind,
        size: 10,
        created_at: '2024-01-01 10:00:00',
        updated_at: '2024-01-01 10:00:00',
      });
      await insert('images', {
        imageable_id: owner.getKey(),
        imageable_type: kind,
        size: 20,
        created_at: '2024-06-01 10:00:00',
        updated_at: '2024-06-01 10:00:00',
      });
    }

    const latestPostImage = await post.latestImage().getResults();
    expect(latestPostImage?.getAttribute('size')).toBe(20);
    expect(latestPostImage?.getAttribute('imageable_type')).toBe('post');

    const users = await User.query().with('latestImage').get();
    const eagerImage = users[0].getRelation('latestImage');
    expect(eagerImage?.getAttribute('size')).toBe(20);
    expect(eagerImage?.getAttribute('imageable_type')).toBe('user');
  });

  it('filters and counts by the winner relation, not the whole group', async () => {
    const ada = await seededUser();
    await User.create({ name: 'Lonely' });

    expect((await User.query().has('latestPost').get()).map((user) => user.getAttribute('name'))).toEqual(['Ada']);

    const counted = await User.query().orderBy('id').withCount('latestPost').withExists('latestPost').get();
    expect(counted.map((user) => user.getAttribute('latest_post_count'))).toEqual([1, 0]);
    expect(counted.map((user) => user.getAttribute('latest_post_exists'))).toEqual([true, false]);

    void ada;
  });

  // -------------------------------------------------------------------------
  // Default models
  // -------------------------------------------------------------------------

  it('keeps defaults distinguishable from persisted null and out of the database', async () => {
    const withProfile = await User.create({ name: 'Ada' });
    await insert('profiles', { user_id: withProfile.getKey(), bio: 'Mathematician' });
    const withoutProfile = await User.create({ name: 'Grace' });

    statements.length = 0;

    const users = await User.query().orderBy('id').with('profileWithDefault').get();

    expect(users[0].getRelation('profileWithDefault').getAttribute('bio')).toBe('Mathematician');
    expect(users[0].getRelation('profileWithDefault').exists).toBe(true);

    const fallback = users[1].getRelation('profileWithDefault');
    expect(fallback instanceof Profile).toBe(true);
    expect(fallback.exists).toBe(false);
    expect(fallback.getAttribute('bio')).toBe('No bio yet.');
    expect(fallback.getAttribute('user_id')).toBe(withoutProfile.getKey());
    expect(users[1].relationLoaded('profileWithDefault')).toBe(true);

    // Reads never insert: only selects ran and the profiles table is unchanged.
    expect(statements.every((sql) => sql.trim().toUpperCase().startsWith('SELECT'))).toBe(true);
    expect(await Profile.query().count()).toBe(1);

    // The default survives serialization as the relation's object value.
    const serialized = users[1].toObject();
    expect(serialized.profileWithDefault).toMatchObject({ bio: 'No bio yet.' });
    expect(serialized.profileWithDefault.exists ?? false).toBe(false);
  });

  it('serializes a lazy default through load() too', async () => {
    const grace = await User.create({ name: 'Grace' });

    await grace.loadMissing('profileWithDefault');

    const loaded = grace.getRelation('profileWithDefault');
    expect(loaded.exists).toBe(false);
    expect(grace.toObject().profileWithDefault).toMatchObject({ bio: 'No bio yet.' });
  });

  it('saves a default into a correctly linked row on demand', async () => {
    const grace = await User.create({ name: 'Grace' });

    const profile = (await grace.profileWithDefault().getResults())!;
    profile.setAttribute('bio', 'Written later');
    await profile.save();

    expect(profile.exists).toBe(true);
    const found = await grace.profile().getResults();
    expect(found?.getAttribute('bio')).toBe('Written later');
  });

  // -------------------------------------------------------------------------
  // Chaperone lifecycle
  // -------------------------------------------------------------------------

  /**
   * A post (with an aged timestamp) and a comment that chaperones it
   */
  async function chaperoneFixture(): Promise<{ post: Post; comment: Comment }> {
    const post = await Post.create({ title: 'Hello', views: 1 });
    await adapter.query('UPDATE posts SET updated_at = ?, published_at = ? WHERE id = ?', [
      '2020-01-01 00:00:00',
      '2020-01-01 00:00:00',
      post.getKey(),
    ]);

    const comment = await Comment.create({ post_id: post.getKey(), body: 'wise' });
    return { post, comment };
  }

  async function reload(table: string, id: any): Promise<Record<string, any>> {
    const [row] = await adapter.select(`SELECT * FROM ${table} WHERE id = ?`, [id]);
    return row;
  }

  it('touches the configured owner columns when the child is saved', async () => {
    const { post, comment } = await chaperoneFixture();
    await comment.chaperonedPost(); // resolve once to register the chaperone

    comment.setAttribute('body', 'wiser');
    const saved = await comment.save();
    expect(saved).toBe(true);

    const stored = await reload('posts', post.getKey());
    expect(stored.updated_at).not.toBe('2020-01-01 00:00:00');
    expect(stored.published_at).toBe('2020-01-01 00:00:00');
  });

  it('honours custom touch columns and touches only those', async () => {
    const { post, comment } = await chaperoneFixture();
    await comment.stampedPost();

    comment.setAttribute('body', 'wiser');
    await comment.save();

    const stored = await reload('posts', post.getKey());
    expect(stored.published_at).not.toBe('2020-01-01 00:00:00');
    expect(stored.updated_at).toBe('2020-01-01 00:00:00');
  });

  it('skips the touch while the child references no owner', async () => {
    const comment = await Comment.create({ body: 'homeless' });
    await comment.chaperonedPost();

    updates.length = 0;
    comment.setAttribute('body', 'still homeless');
    await comment.save();

    expect(updates.some((sql) => sql.includes('"posts"'))).toBe(false);
  });

  it('mirrors the touch onto a loaded owner copy in memory', async () => {
    const { post, comment } = await chaperoneFixture();
    void post;

    const loaded = await comment.chaperonedPost().getResults();
    expect(loaded?.getAttribute('updated_at')).toBe('2020-01-01 00:00:00');

    comment.setAttribute('body', 'wiser');
    await comment.save();

    expect(comment.getRelation('chaperonedPost')?.getAttribute('updated_at')).not.toBe('2020-01-01 00:00:00');
    // The mirror is a computed stamp, not a pending edit.
    expect(loaded?.isDirty()).toBe(false);
  });

  it('cleans the child reference when the child is deleted', async () => {
    const { post, comment } = await chaperoneFixture();
    await comment.chaperonedPost();

    expect(await comment.delete()).toBe(true);

    const stored = await reload('comments', comment.getKey());
    // Soft delete: the row survives, the owner link does not.
    expect(stored.post_id).toBeNull();
    expect(stored.deleted_at).not.toBeNull();
    expect(await reload('posts', post.getKey())).toBeTruthy();

    // And in memory the child no longer claims an owner.
    expect(comment.getAttribute('post_id')).toBeNull();
    expect(comment.getRelation('chaperonedPost')).toBeNull();
  });

  it('runs the chaperone through queries only, so no lifecycle loops form', async () => {
    const { post, comment } = await chaperoneFixture();
    await comment.chaperonedPost();

    // The post itself chaperones its author: saving the comment must not pull
    // the author through a second chaperone round, because the touch is a raw
    // update on posts that fires no Post events at all.
    const author = await User.create({ name: 'Ada' });
    post.setAttribute('user_id', author.getKey());
    await post.save();
    await post.chaperonedUser();

    updates.length = 0;
    comment.setAttribute('body', 'wiser');
    await comment.save();

    // The comment's own UPDATE plus the chaperone's touch of posts - and no
    // cascade into the author's row: the touch is a raw query update, so the
    // Post events a chained chaperone would hook into never fire at all.
    expect(updates).toHaveLength(2);
    expect(updates.some((sql) => sql.includes('"users"'))).toBe(false);
  });

  it('chaperoneWithDefault reads a missing owner as an unsaved default', async () => {
    const comment = await Comment.create({ post_id: 999, body: 'orphan' });
    await comment.chaperonedDefaultPost();

    const owner = (await comment.chaperonedDefaultPost().getResults())!;
    expect(owner instanceof Post).toBe(true);
    expect(owner.exists).toBe(false);
    expect(owner.getAttribute('title')).toBe('Ghost post');

    statements.length = 0;
    inserts.length = 0;
    await comment.save();

    // The chaperone half still runs: the touch is keyed by the owner id and can
    // never insert the ghost row - the table count proves the read stayed clean.
    expect(inserts).toHaveLength(0);
    expect(await Post.query().where('id', '=', 999).count()).toBe(0);
  });

  it('chaperones the morph inverse through the type column', async () => {
    const post = await Post.create({ title: 'Hello', views: 1 });
    await adapter.query('UPDATE posts SET updated_at = ? WHERE id = ?', ['2020-01-01 00:00:00', post.getKey()]);

    const comment = await Comment.create({
      post_id: null,
      imageable_id: post.getKey(),
      imageable_type: 'post',
      body: 'polymorphic',
    });
    await comment.imageable();

    comment.setAttribute('body', 'still polymorphic');
    await comment.save();

    const stored = await reload('posts', post.getKey());
    expect(stored.updated_at).not.toBe('2020-01-01 00:00:00');

    // Delete cleans both link columns for a morph inverse.
    expect(await comment.delete()).toBe(true);
    const cleaned = await reload('comments', comment.getKey());
    expect(cleaned.imageable_id).toBeNull();
    expect(cleaned.imageable_type).toBeNull();
  });

  it('leaves the touch to the relation method when explicitly asked', async () => {
    const { post, comment } = await chaperoneFixture();
    await insert('posts', {
      user_id: null,
      title: 'Unrelated',
      views: 2,
      updated_at: '2020-01-01 00:00:00',
    });

    await comment.chaperonedPost().touch();

    const stored = await reload('posts', post.getKey());
    expect(stored.updated_at).not.toBe('2020-01-01 00:00:00');

    // Only the owner row is stamped - the relation query is constrained.
    const rows = await adapter.select('SELECT updated_at FROM posts WHERE title = ?', ['Unrelated']);
    expect(rows[0].updated_at).toBe('2020-01-01 00:00:00');
  });

  // -------------------------------------------------------------------------
  // Group limits and statement counts
  // -------------------------------------------------------------------------

  it('keeps eager one-of-many at one statement per relation however many parents', async () => {
    for (const name of ['Ada', 'Grace', 'Hopper', 'Noether']) {
      await seededUser(name);
    }

    statements.length = 0;
    const users = await User.query().with(['latestPost', 'limitedPosts']).get();

    // one for the users, one per eager relation: never one per parent.
    expect(statements).toHaveLength(3);

    const perUser = users.map((user) => ({
      latest: title(user.getRelation('latestPost')),
      limited: user.getRelation('limitedPosts').map((post: Post) => post.getAttribute('title')),
    }));

    expect(perUser).toHaveLength(4);
    for (const row of perUser) {
      expect(row.latest).toBe('Newest B');
      expect(row.limited).toEqual(['Old', 'Newest A']);
    }
  });
});
