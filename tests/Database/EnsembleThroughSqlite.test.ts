/**
 * Through relationships against a real SQLite database
 *
 * The SQL suite pins the statements; this one proves the behaviour the ticket
 * promises: a country reaches its posts through their authors, eager loads
 * answer every parent in one statement, soft-deleted users hide their posts
 * from the walk, and existence filters and counts agree with the direct reads.
 *
 * better-sqlite3 is an optional dependency (and needs a native build), so the
 * integration suite only runs when the driver is actually installed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { GlobalScopeRegistry } from '@/Database/Ensemble/GlobalScopeRegistry';
import { WITH_BETTER_SQLITE } from './support';

const SCHEMA = `
  CREATE TABLE countries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    code TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    country_id INTEGER,
    country_ref TEXT,
    ref_id INTEGER,
    created_at TEXT,
    updated_at TEXT,
    deleted_at TEXT
  );
  CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    author_id INTEGER,
    title TEXT,
    views INTEGER,
    created_at TEXT,
    updated_at TEXT,
    deleted_at TEXT
  );
  CREATE TABLE comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER,
    body TEXT,
    created_at TEXT,
    updated_at TEXT
  );
`;

// ---------------------------------------------------------------------------
// Test models
// ---------------------------------------------------------------------------

class Country extends Ensemble {
  static fillable: string[] = ['name', 'code'];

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
  static fillable: string[] = ['name', 'country_id', 'country_ref', 'ref_id'];

  getTable(): string {
    return 'users';
  }
}

class Post extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['user_id', 'author_id', 'title', 'views'];

  getTable(): string {
    return 'posts';
  }

  comments() {
    return this.hasMany(Comment, 'post_id');
  }
}

class Comment extends Ensemble {
  static fillable: string[] = ['post_id', 'body'];

  getTable(): string {
    return 'comments';
  }
}

describe.skipIf(!WITH_BETTER_SQLITE)('Through relationships (better-sqlite3)', () => {
  let adapter: DrizzleAdapter;
  let statements: string[];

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

    // Record every statement the models run: that count is how "no N+1" is
    // measured here, rather than by eyeballing generated SQL.
    statements = [];
    const select = adapter.select.bind(adapter);
    adapter.select = ((sql: string, bindings?: any[]) => {
      statements.push(sql);
      return select(sql, bindings);
    }) as typeof adapter.select;
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  /**
   * A country with `userCount` authors, each carrying one post whose views run
   * 10..n; the custom-key columns mirror the default ones for every row.
   */
  async function seedCountry(name: string, userCount: number): Promise<Country> {
    const country = await Country.create({ name, code: name.toLowerCase() });

    for (let index = 0; index < userCount; index++) {
      const user = await User.create({
        name: `${name} author ${index}`,
        country_id: country.getKey(),
        country_ref: name.toLowerCase(),
        ref_id: 100 + index,
      });

      await Post.create({
        user_id: user.getKey(),
        author_id: user.getAttribute('ref_id'),
        title: `${name} post ${index}`,
        views: 10 * (index + 1),
      });
    }

    return country;
  }

  const titles = (posts: Post[]) => posts.map((post) => post.getAttribute('title'));

  // -------------------------------------------------------------------------
  // Direct reads
  // -------------------------------------------------------------------------

  it('returns the posts a country reaches through its authors', async () => {
    const wales = await seedCountry('Wales', 2);
    await seedCountry('Scotland', 1);

    const posts = await wales.posts().getResults();

    expect(titles(posts).sort()).toEqual(['Wales post 0', 'Wales post 1']);
    // the through key rides along so rows know the parent they matched
    expect(posts[0].getAttribute('laravel_through_key')).toBe(wales.getKey());
  });

  it('returns at most one model for a has-one-through read', async () => {
    const wales = await seedCountry('Wales', 2);

    const top = await wales.topPost().getResults();

    expect(top).toBeInstanceOf(Post);
    expect(titles([top!])).toContain('Wales post 0');

    const scotland = await seedCountry('Scotland', 0);
    expect(await scotland.topPost().getResults()).toBeNull();
  });

  it('honours custom keys and column names', async () => {
    const wales = await seedCountry('Wales', 2);

    const posts = await wales.contributedPosts().getResults();

    expect(titles(posts).sort()).toEqual(['Wales post 0', 'Wales post 1']);
  });

  it('reads a relation through models that share table defaults', async () => {
    const wales = await seedCountry('Wales', 1);
    const scotland = await seedCountry('Scotland', 1);

    expect(titles(await scotland.posts().getResults())).toEqual(['Scotland post 0']);
    expect(titles(await wales.posts().getResults())).toEqual(['Wales post 0']);
  });

  // -------------------------------------------------------------------------
  // Eager loads
  // -------------------------------------------------------------------------

  it('eager loads the posts of every country in two statements', async () => {
    await seedCountry('Wales', 2);
    await seedCountry('Scotland', 1);
    await Country.create({ name: 'Atlantica' });

    statements.length = 0;
    const countries = await Country.query().orderBy('id').with('posts').get();

    // one select for the countries and one for the whole through relation
    expect(statements).toHaveLength(2);

    expect(titles(countries[0].getRelation('posts') as EnsembleCollection<Post>).sort()).toEqual([
      'Wales post 0',
      'Wales post 1',
    ]);
    expect(titles(countries[1].getRelation('posts') as EnsembleCollection<Post>)).toEqual(['Scotland post 0']);
    expect(countries[2].getRelation('posts')).toHaveLength(0);
  });

  it('eager loads has-one-through with one model per parent', async () => {
    await seedCountry('Wales', 2);
    await seedCountry('Scotland', 1);

    statements.length = 0;
    const countries = await Country.query().orderBy('id').with('topPost').get();

    expect(statements).toHaveLength(2);
    expect((countries[0].getRelation('topPost') as Post).getAttribute('title')).toBe('Wales post 0');
    expect((countries[1].getRelation('topPost') as Post).getAttribute('title')).toBe('Scotland post 0');
  });

  it('nested eager loads keep children with their own parents', async () => {
    const wales = await seedCountry('Wales', 1);
    await seedCountry('Scotland', 1);

    const post = (await wales.posts().getResults())[0];
    await Comment.create({ post_id: post.getKey(), body: 'Welsh nice' });
    const scotland = await Country.query().where('name', '=', 'Scotland').first();
    const scotsPost = (await scotland!.posts().getResults())[0];
    await Comment.create({ post_id: scotsPost.getKey(), body: 'Scots nice' });

    statements.length = 0;
    const countries = await Country.query().orderBy('id').with('posts.comments').get();

    // countries, the through posts for both, the comments for all posts
    expect(statements).toHaveLength(3);

    const welshPosts = countries[0].getRelation('posts') as EnsembleCollection<Post>;
    const scotsPosts = countries[1].getRelation('posts') as EnsembleCollection<Post>;
    expect(
      (welshPosts[0].getRelation('comments') as EnsembleCollection<Comment>).map((c) => c.getAttribute('body'))
    ).toEqual(['Welsh nice']);
    expect(
      (scotsPosts[0].getRelation('comments') as EnsembleCollection<Comment>).map((c) => c.getAttribute('body'))
    ).toEqual(['Scots nice']);
  });

  it('constrains an eager load through the relation callback', async () => {
    await seedCountry('Wales', 2);
    await seedCountry('Scotland', 1);

    const countries = await Country.query()
      .orderBy('id')
      .with({
        posts: (relation: any) => relation.getQuery().where('posts.views', '>', 10),
      })
      .get();

    expect(titles(countries[0].getRelation('posts') as EnsembleCollection<Post>)).toEqual(['Wales post 1']);
    expect(countries[1].getRelation('posts')).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // Existence queries and aggregates
  // -------------------------------------------------------------------------

  it('keeps the countries a through relation has posts for', async () => {
    await seedCountry('Wales', 2);
    await seedCountry('Scotland', 1);
    await Country.create({ name: 'Atlantica' });

    const withPosts = await Country.query().has('posts').orderBy('id').get();
    const withTwo = await Country.query().has('posts', 2).get();
    const withoutPosts = await Country.query().doesntHave('posts').get();

    expect(withPosts.map((c) => c.getAttribute('name')).sort()).toEqual(['Scotland', 'Wales']);
    expect(withTwo.map((c) => c.getAttribute('name'))).toEqual(['Wales']);
    expect(withoutPosts.map((c) => c.getAttribute('name'))).toEqual(['Atlantica']);
  });

  it('constrains a through existence check with whereHas', async () => {
    await seedCountry('Wales', 2);
    await seedCountry('Scotland', 1);

    const highView = await Country.query()
      .whereHas('posts', (query: any) => query.where('posts.views', '>', 15))
      .get();

    expect(highView.map((c) => c.getAttribute('name'))).toEqual(['Wales']);
  });

  it('counts and sums a through relation with one grouped query', async () => {
    await seedCountry('Wales', 2);
    await seedCountry('Scotland', 1);
    await Country.create({ name: 'Atlantica' });

    statements.length = 0;
    const countries = await Country.query().orderBy('id').withCount('posts').withSum('posts', 'views').get();

    // one select, one grouped count and one grouped sum
    expect(statements).toHaveLength(3);
    expect(countries.map((c) => c.getAttribute('posts_count'))).toEqual([2, 1, 0]);
    expect(countries.map((c) => c.getAttribute('posts_sum_views'))).toEqual([30, 10, null]);
  });

  it('loads whether a through relation exists onto the parents', async () => {
    await seedCountry('Wales', 1);
    await Country.create({ name: 'Atlantica' });

    const countries = await Country.query().orderBy('id').withExists('posts').get();

    expect(countries.map((c) => c.getAttribute('posts_exists'))).toEqual([true, false]);
  });

  it('loadCount on a fetched country agrees with withCount', async () => {
    await seedCountry('Wales', 2);
    const [wales] = await Country.query().where('name', '=', 'Wales').get();

    await wales.loadCount('posts');

    expect(wales.getAttribute('posts_count')).toBe(2);
  });

  // -------------------------------------------------------------------------
  // Soft deletes and global scopes
  // -------------------------------------------------------------------------

  it('hides posts of soft-deleted authors from the walk', async () => {
    const wales = await seedCountry('Wales', 2);

    const [author] = await User.query().orderBy('id').get();
    await author.delete();

    expect(titles(await wales.posts().getResults())).toEqual(['Wales post 1']);
    expect(await wales.posts().getResults()).toHaveLength(1);

    const kept = await wales.posts().withTrashedParents().getResults();
    expect(titles(kept).sort()).toEqual(['Wales post 0', 'Wales post 1']);
  });

  it('keeps soft-deleted posts out of direct reads, counts and existence checks', async () => {
    const wales = await seedCountry('Wales', 2);
    const posts = await wales.posts().getResults();
    await posts[0].delete();

    expect(titles(await wales.posts().getResults())).toEqual(['Wales post 1']);
    expect(titles(await wales.posts().withTrashed().getResults()).sort()).toEqual(['Wales post 0', 'Wales post 1']);

    const [counted] = await Country.query().orderBy('id').withCount('posts').get();
    expect(counted.getAttribute('posts_count')).toBe(1);

    // Taking the last live post out empties the walk for good
    await posts[1].delete();

    expect(await wales.posts().getResults()).toEqual([]);
    expect(await wales.topPost().getResults()).toBeNull();
    expect(await Country.query().has('posts').get()).toEqual([]);
    expect((await Country.query().withCount('posts').get())[0].getAttribute('posts_count')).toBe(0);
  });

  it('applies a global scope of the related model to the joined query', async () => {
    const wales = await seedCountry('Wales', 2);

    Post.addGlobalScope('popular', (builder: any) => builder.where('posts.views', '>', 15));
    try {
      expect(titles(await wales.posts().getResults())).toEqual(['Wales post 1']);

      const countries = await Country.query().orderBy('id').with('posts').get();
      expect(countries[0].getRelation('posts')).toHaveLength(1);

      expect(await Country.query().has('posts').count()).toBe(1);
    } finally {
      GlobalScopeRegistry.remove(Post, 'popular');
    }
  });
});
