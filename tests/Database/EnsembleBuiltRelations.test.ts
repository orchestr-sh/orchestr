/**
 * Built-output relation imports
 *
 * Relation classes used to be reached through runtime `require('@/...')`
 * resolution, which works while vitest aliases the sources but breaks in the
 * published ESM and CJS bundles. This suite builds the package (when the
 * output is missing or older than the sources) and drives through- and
 * morph-relation queries through both real entry points, so a relation that
 * cannot load from `dist/` fails here rather than in a consumer's app.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, expect } from 'vitest';
import { hasBetterSqlite } from './support';

const ROOT = path.resolve(__dirname, '../..');
const DIST_ENTRY = path.join(ROOT, 'dist/index.mjs');

/**
 * Whether `dist/` predates any file under `src/`
 */
function distIsStale(): boolean {
  if (!existsSync(DIST_ENTRY) || !existsSync(path.join(ROOT, 'dist/index.cjs'))) {
    return true;
  }

  const builtAt = statSync(DIST_ENTRY).mtimeMs;
  const stack = [path.join(ROOT, 'src')];

  while (stack.length > 0) {
    for (const entry of readdirSync(stack.pop()!, { withFileTypes: true })) {
      const child = path.join(entry.parentPath, entry.name);
      if (entry.isDirectory()) {
        stack.push(child);
      } else if (statSync(child).mtimeMs > builtAt) {
        return true;
      }
    }
  }

  return false;
}

/**
 * The built package entry points, rebuilt first when they cannot exist or lag
 * behind the sources.
 */
async function loadBuiltPackage(): Promise<{ esm: any; cjs: any }> {
  if (distIsStale()) {
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'ignore', timeout: 240_000 });
  }

  const esm = await import(pathToFileURL(DIST_ENTRY).href);
  const cjs = createRequire(pathToFileURL(path.join(ROOT, 'package.json')).href)(path.join(ROOT, 'dist/index.cjs'));

  return { esm, cjs };
}

/**
 * Every relation class the ticket promises, from one built module
 */
function assertRelationExports(pkg: any): void {
  for (const name of [
    'Relation',
    'HasOne',
    'HasMany',
    'HasOneOrManyThrough',
    'HasOneThrough',
    'HasManyThrough',
    'BelongsTo',
    'BelongsToMany',
    'MorphOne',
    'MorphMany',
    'MorphTo',
    'MorphToMany',
    'MorphedByMany',
    'MorphMap',
    'Pivot',
    'MorphPivot',
  ]) {
    expect(typeof pkg[name], `${name} in ${pkg === undefined ? 'missing module' : 'built output'}`).toBe('function');
  }

  expect(Object.getPrototypeOf(pkg.HasManyThrough)).toBe(pkg.HasOneOrManyThrough);
  expect(Object.getPrototypeOf(pkg.HasOneOrManyThrough)).toBe(pkg.Relation);
  expect(Object.getPrototypeOf(pkg.MorphPivot)).toBe(pkg.Pivot);
}

/**
 * A through relation and a morph relation walked end to end through one built
 * module: classes from `dist/` extend `dist/`'s Ensemble, resolve through
 * `dist/`'s MorphMap and run against a real in-memory database.
 */
async function exerciseRelations(pkg: any): Promise<void> {
  const adapter = new pkg.DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
  await adapter.connect();

  for (const statement of [
    'CREATE TABLE countries (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, created_at TEXT, updated_at TEXT)',
    'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, country_id INTEGER, created_at TEXT, updated_at TEXT)',
    'CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, title TEXT, created_at TEXT, updated_at TEXT)',
    'CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT, imageable_id INTEGER, imageable_type TEXT, size INTEGER, created_at TEXT, updated_at TEXT)',
  ]) {
    await adapter.query(statement);
  }

  const manager = new pkg.DatabaseManager({
    default: 'main',
    connections: { main: { adapter: 'drizzle', driver: 'better-sqlite3', database: ':memory:' } },
  });
  manager.registerAdapter('drizzle', () => adapter);
  pkg.Ensemble.setConnectionResolver(manager);

  class Post extends pkg.Ensemble {
    static fillable = ['user_id', 'title'];

    getTable() {
      return 'posts';
    }

    images() {
      return this.morphMany(Image, 'imageable');
    }
  }

  class User extends pkg.Ensemble {
    static fillable = ['name', 'country_id'];

    getTable() {
      return 'users';
    }
  }

  class Image extends pkg.Ensemble {
    static fillable = ['imageable_id', 'imageable_type', 'size'];

    getTable() {
      return 'images';
    }

    imageable() {
      return this.morphTo('imageable');
    }
  }

  class Country extends pkg.Ensemble {
    static fillable = ['name'];

    getTable() {
      return 'countries';
    }

    posts() {
      return this.hasManyThrough(Post, User);
    }
  }

  pkg.MorphMap.set({ post: Post, image: Image });

  const wales = await Country.create({ name: 'Wales' });
  const scotland = await Country.create({ name: 'Scotland' });
  const ada = await User.create({ name: 'Ada', country_id: wales.getKey() });
  const grace = await User.create({ name: 'Grace', country_id: scotland.getKey() });
  const post = await Post.create({ user_id: ada.getKey(), title: 'Built post' });
  await Post.create({ user_id: grace.getKey(), title: 'Other post' });
  await Image.create({ imageable_id: post.getKey(), imageable_type: 'post', size: 2 });

  try {
    const relation = wales.posts();
    expect(relation).toBeInstanceOf(pkg.HasManyThrough);

    const posts = await relation.getResults();
    expect(posts.map((model: any) => model.getAttribute('title'))).toEqual(['Built post']);

    const countries = await Country.query().orderBy('id').with('posts').get();
    expect(countries[0].getRelation('posts')).toHaveLength(1);
    expect(countries[1].getRelation('posts')).toHaveLength(1);

    const [image] = await post.images().getResults();
    expect(image.getAttribute('size')).toBe(2);

    const images = await Image.query().with('imageable').get();
    expect(images[0].getRelation('imageable')).toBeInstanceOf(Post);
    expect(images[0].getRelation('imageable').getAttribute('title')).toBe('Built post');
  } finally {
    await adapter.disconnect();
    pkg.MorphMap.clear();
  }
}

const WITH_DRIVER = await hasBetterSqlite();

describe('built package outputs', () => {
  it('exports and runs through and morph relations from the ESM and CJS outputs', async () => {
    const { esm, cjs } = await loadBuiltPackage();

    assertRelationExports(esm);
    assertRelationExports(cjs);

    if (WITH_DRIVER) {
      await exerciseRelations(esm);
      await exerciseRelations(cjs);
    }
  }, 240_000);
});
