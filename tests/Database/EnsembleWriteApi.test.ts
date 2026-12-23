/**
 * Ensemble write and lifecycle API against a recording adapter
 *
 * What the integration suite proves with a real index, this one pins in the
 * statements themselves: the SQL a bulk write compiles to, the binding order it
 * flattens into, and which queries never run when a quiet variant or a touch
 * window says they must not. Every method still goes through the shared query
 * builder, so the recorded statements are the whole contract.
 */

import { describe, it, expect, afterEach } from 'vitest';
import type { DatabaseAdapter } from '@/Database/Contracts/DatabaseAdapter';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { recordAdapter, type ExecutedQuery } from './Query/support';

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

class User extends Ensemble {
  static fillable: string[] = ['name', 'email', 'votes', 'views'];
  protected timestamps: boolean = false;

  getTable(): string {
    return 'users';
  }
}

/** Timestamps on, so the bulk-write helpers have a clock to stamp. */
class Article extends Ensemble {
  static fillable: string[] = ['title', 'slug', 'views', 'score'];

  getTable(): string {
    return 'articles';
  }
}

/** Guarded `is_admin`, for the force- and quiet-create pair. */
class Account extends Ensemble {
  static fillable: string[] = ['name'];
  protected timestamps: boolean = false;

  getTable(): string {
    return 'accounts';
  }
}

/** The owner half of a chaperoned pair, with its own clock. */
class Person extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'people';
  }
}

class Pet extends Ensemble {
  static fillable: string[] = ['person_id', 'name'];

  getTable(): string {
    return 'pets';
  }

  person() {
    return this.belongsTo(Person, 'person_id', undefined, 'person').chaperone();
  }
}

// ---------------------------------------------------------------------------
// Fixture plumbing
// ---------------------------------------------------------------------------

let queries: ExecutedQuery[];
let adapter: DatabaseAdapter;
let manager: DatabaseManager;

function useRecorder(results: Partial<Record<ExecutedQuery['method'], any>> = {}): void {
  const recorder = recordAdapter(results);

  queries = recorder.queries;
  adapter = recorder.adapter;

  manager = new DatabaseManager({
    default: 'test',
    connections: { test: { adapter: 'recording', driver: 'sqlite', database: ':memory:' } },
  });
  manager.registerAdapter('recording', () => adapter);
  Ensemble.setConnectionResolver(manager);
}

/**
 * An adapter whose insert is rejected by a unique index, with the row that
 * won the race waiting behind it in the selects.
 */
function useConflictAdapter(existing: Record<string, any>[]): void {
  useRecorder({ select: existing });

  adapter.insert = async (sql: string, bindings: any[]) => {
    queries.push({ method: 'insert', sql, bindings });

    throw new Error(`Query failed: UNIQUE constraint failed: users.email\nSQL: ${sql}`);
  };
}

function row(attributes: Record<string, any>): Record<string, any> {
  return attributes;
}

function persisted<T extends Ensemble>(model: T): T {
  model.exists = true;
  (model as any).syncOriginal();
  return model;
}

afterEach(() => {
  User.forgetObservers();
  Article.forgetObservers();
  Account.forgetObservers();
  Person.forgetObservers();
  Pet.forgetObservers();
});

// ===========================================================================
// The find-or-write family
// ===========================================================================

describe('Ensemble – find-or-write family', () => {
  it('firstOrCreate reads first and only writes on a miss', async () => {
    useRecorder({ select: [row({ id: 1, name: 'Ada' })] });

    const found = await User.firstOrCreate({ email: 'ada@example.com' }, { name: 'Ada' });

    expect(found.getKey()).toBe(1);
    expect(queries.map((query) => query.method)).toEqual(['select']);

    useRecorder({ select: [], insert: 7 });
    const created = await User.firstOrCreate({ email: 'grace@example.com' }, { name: 'Grace' });

    expect(created.exists).toBe(true);
    expect(created.getKey()).toBe(7);
    // The miss hands the write to createOrFirst: exactly one insert follows.
    expect(queries.map((query) => query.method)).toEqual(['select', 'insert']);
  });

  it('createOrFirst reads back the winner behind the refused insert', async () => {
    useConflictAdapter([row({ id: 9, name: 'Ada', email: 'ada@example.com' })]);

    const user = await User.createOrFirst({ email: 'ada@example.com' }, { name: 'Ada' });

    expect(user.getKey()).toBe(9);
    expect(queries.map((query) => query.method)).toEqual(['insert', 'select']);
  });

  it('createOrFirst lets a non-unique failure through', async () => {
    useRecorder();

    adapter.insert = async () => {
      throw new Error('Query failed: no such column: nope');
    };

    await expect(User.createOrFirst({ email: 'ada@example.com' })).rejects.toThrow('no such column');
  });

  it('updateOrCreate fills the found row and never touches a fresh one twice', async () => {
    useRecorder({ select: [row({ id: 1, name: 'Ada', email: 'ada@example.com' })], update: 1 });

    const updated = await User.updateOrCreate({ email: 'ada@example.com' }, { name: 'Augusta' });

    expect(updated.getAttribute('name')).toBe('Augusta');
    expect(queries.map((query) => query.method)).toEqual(['select', 'update']);
    expect(queries[1].sql).toBe('UPDATE "users" SET "name" = ? WHERE "id" = ?');
  });

  it('incrementOrCreate defaults the new row and steps the old one', async () => {
    useRecorder({ select: [], insert: 3 });

    const created = await User.incrementOrCreate({ email: 'ada@example.com' }, 'votes', 10, 1);

    expect(created.getAttribute('votes')).toBe(10);
    expect(created.wasRecentlyCreated).toBe(true);
    expect(queries[1].bindings).toEqual(['ada@example.com', 10]);

    useRecorder({ select: [row({ id: 1, email: 'ada@example.com', votes: 10 })], update: 1 });

    const counted = await User.incrementOrCreate({ email: 'ada@example.com' }, 'votes', 10, 3);

    expect(counted.getKey()).toBe(1);
    expect(counted.getAttribute('votes')).toBe(13);
    // The step is one database-side arithmetic statement, not a full save.
    expect(queries[1].sql).toBe('UPDATE "users" SET "votes" = "votes" + ? WHERE "id" = ?');
    expect(queries[1].bindings).toEqual([3, 1]);
  });

  it('a callback stands in for the values half, as it does in Laravel', async () => {
    useRecorder({ select: [], insert: 5 });

    const user = await User.firstOrCreate({ email: 'ada@example.com' }, () => ({ name: 'Lazy' }));

    expect(user.getAttribute('name')).toBe('Lazy');
  });

  it('the builder is the one home for the family', async () => {
    useRecorder({ select: [row({ id: 2, name: 'Ada' })] });

    const query = User.query();
    const found = await query.firstOrCreate({ name: 'Ada' });

    expect(found.getKey()).toBe(2);
    // The search ran on a clone: the caller's builder kept its own clause list.
    const again = await query.firstOrCreate({ name: 'Ada' });

    expect(again.getKey()).toBe(2);
    expect(queries).toHaveLength(2);
  });
});

// ===========================================================================
// Quiet creation and mass assignment
// ===========================================================================

describe('Ensemble – quiet and forced creation', () => {
  it('createQuietly writes without a sound', async () => {
    useRecorder({ insert: 1 });

    const events: string[] = [];
    User.observe({
      saving: () => void events.push('saving'),
      creating: () => void events.push('creating'),
      created: () => void events.push('created'),
      saved: () => void events.push('saved'),
    });

    const user = await User.createQuietly({ email: 'ada@example.com', name: 'Ada' });

    expect(user.exists).toBe(true);
    expect(queries[0].sql).toBe('INSERT INTO "users" ("email", "name") VALUES (?, ?)');
    expect(events).toEqual([]);
  });

  it('forceCreate writes the guarded column create drops', async () => {
    useRecorder({ insert: 1 });

    const guarded = await Account.create({ name: 'Ada', is_admin: true });
    expect(guarded.getAttribute('is_admin')).toBeUndefined();

    const forced = await Account.forceCreate({ name: 'Ada', is_admin: true });

    expect(forced.getAttribute('is_admin')).toBe(true);
    expect(queries[1].sql).toBe('INSERT INTO "accounts" ("name", "is_admin") VALUES (?, ?)');
  });

  it('forceCreateQuietly is both, and pending attributes ride along', async () => {
    useRecorder({ insert: 2 });

    const events: string[] = [];
    Account.observe({ creating: () => void events.push('creating'), saved: () => void events.push('saved') });

    const forced = await Account.query().withAttributes({ plan: 'pro' }).forceCreateQuietly({ name: 'Ada' });

    expect(forced.getAttribute('plan')).toBe('pro');
    expect(forced.getAttribute('is_admin')).toBeUndefined();
    expect(queries[0].sql).toBe('INSERT INTO "accounts" ("plan", "name") VALUES (?, ?)');
    expect(events).toEqual([]);
  });

  it('saveQuietly, updateQuietly and deleteQuietly suppress only events', async () => {
    useRecorder({ update: 1, delete: 1 });

    const events: string[] = [];
    User.observe({
      saving: () => void events.push('saving'),
      updating: () => void events.push('updating'),
      updated: () => void events.push('updated'),
      saved: () => void events.push('saved'),
      deleting: () => void events.push('deleting'),
      deleted: () => void events.push('deleted'),
    });

    const user = persisted(new User({ id: 1, name: 'Ada' }, true));

    // An edit in hand is what a quiet save carries to the table.
    user.setAttribute('votes', 3);
    expect(await user.saveQuietly()).toBe(true);
    expect(await user.updateQuietly({ name: 'Augusta' })).toBe(true);
    expect(await user.deleteQuietly()).toBe(true);

    expect(queries.map((query) => query.method)).toEqual(['update', 'update', 'delete']);
    expect(user.getAttribute('votes')).toBe(3);
    expect(events).toEqual([]);
  });

  it('quiet variants do not eat database errors', async () => {
    useRecorder();

    adapter.insert = async () => {
      throw new Error('Query failed: UNIQUE constraint failed');
    };

    await expect(new User({ name: 'Ada' }).saveQuietly()).rejects.toThrow('UNIQUE constraint');
  });

  it('the class-wide window silences every model, related ones included', async () => {
    useRecorder({ insert: 1, update: 1 });

    const events: string[] = [];
    User.observe({ created: () => void events.push('user') });
    Article.observe({ created: () => void events.push('article') });

    await Ensemble.withoutEvents(async () => {
      await User.create({ name: 'Ada' });
      await Article.create({ title: 'Quiet' });
      // Nesting keeps the depth: leaving one window does not open the room.
      await Ensemble.withoutEvents(() => User.create({ name: 'Inner' }));
      expect(events).toEqual([]);
    });

    await User.create({ name: 'Grace' });

    expect(events).toEqual(['user']);
  });
});

// ===========================================================================
// saveOrIgnore
// ===========================================================================

describe('Ensemble – saveOrIgnore', () => {
  it('runs an insert-or-ignore with returning and keeps the row identity', async () => {
    useRecorder({ select: [{ id: 4, email: 'ada@example.com', name: 'Ada' }] });

    const user = new User({ email: 'ada@example.com', name: 'Ada' });

    expect(await user.saveOrIgnore()).toBe(true);
    expect(user.exists).toBe(true);
    expect(user.getKey()).toBe(4);
    expect(queries[0].sql).toBe(
      'INSERT INTO "users" ("email", "name") VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING *'
    );
  });

  it('names the conflict columns when the caller does', async () => {
    useRecorder({ select: [] });

    const user = new User({ email: 'ada@example.com', name: 'Ada' });

    expect(await user.saveOrIgnore({}, ['email'])).toBe(false);
    expect(user.exists).toBe(false);
    expect(user.wasRecentlyCreated).toBe(false);
    expect(queries[0].sql).toContain('ON CONFLICT ("email") DO NOTHING RETURNING *');
  });

  it('refuses a model that already exists', async () => {
    useRecorder();

    await expect(persisted(new User({ id: 1 }, true)).saveOrIgnore()).rejects.toThrow(
      'Cannot use saveOrIgnore on an existing model'
    );
    expect(queries).toHaveLength(0);
  });

  it('a halted creating hook never reaches the table', async () => {
    useRecorder({ select: [{ id: 1 }] });
    User.observe({ creating: () => false });

    expect(await new User({ name: 'Ada' }).saveOrIgnore()).toBe(false);
    expect(queries).toHaveLength(0);
  });
});

// ===========================================================================
// Bulk writes
// ===========================================================================

describe('Ensemble – upsert', () => {
  it('compiles one conflict statement with the timestamps woven in', async () => {
    useRecorder({ update: 2 });

    const affected = await Article.upsert(
      [
        { title: 'A', slug: 'a', views: 1 },
        { title: 'B', slug: 'b', views: 2 },
      ],
      'slug'
    );

    expect(affected).toBe(2);

    const { sql, bindings } = queries[0];

    // Columns arrive in sorted order, with created_at and updated_at woven in
    // ahead of the caller's own; the conflict half refreshes the caller's
    // columns plus updated_at, and never the creation stamp.
    expect(sql).toBe(
      'INSERT INTO "articles" ("created_at", "slug", "title", "updated_at", "views") ' +
        'VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?) ' +
        'ON CONFLICT ("slug") DO UPDATE SET ' +
        '"title" = "excluded"."title", "slug" = "excluded"."slug", "views" = "excluded"."views", ' +
        '"updated_at" = "excluded"."updated_at"'
    );
    expect(bindings).toHaveLength(10);
    expect(bindings[0]).toBeInstanceOf(Date);
    expect(bindings[1]).toBe('a');
    expect(bindings[2]).toBe('A');
    expect(bindings[4]).toBe(1);
  });

  it('honours an explicit update list and binds map values after the row', async () => {
    useRecorder({ update: 1 });

    await Article.query().upsert({ slug: 'a', title: 'New', views: 4 }, 'slug', { views: 0 });

    expect(queries[0].sql).toBe(
      'INSERT INTO "articles" ("created_at", "slug", "title", "updated_at", "views") VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT ("slug") DO UPDATE SET "views" = ?, "updated_at" = "excluded"."updated_at"'
    );
    expect(queries[0].bindings).toHaveLength(6);
    expect(queries[0].bindings[4]).toBe(4);
    expect(queries[0].bindings[5]).toBe(0);
  });

  it('leaves timestamps alone for a model that does not use them', async () => {
    useRecorder({ update: 1 });

    await User.upsert({ email: 'ada@example.com', name: 'Ada' }, 'email', ['name']);

    expect(queries[0].sql).toBe(
      'INSERT INTO "users" ("email", "name") VALUES (?, ?) ' +
        'ON CONFLICT ("email") DO UPDATE SET "name" = "excluded"."name"'
    );
  });

  it('answers zero without rows and inserts plainly with no update list', async () => {
    useRecorder({ insert: true });

    expect(await Article.upsert([], 'slug')).toBe(0);
    expect(queries).toHaveLength(0);

    // Timestamps off: an empty update list stays empty and the statement is a
    // plain insert - the base builder's contract, reached through the model.
    expect(await User.upsert({ email: 'ada@example.com' }, 'email', [])).toBe(1);
    expect(queries[0].sql).toBe('INSERT INTO "users" ("email") VALUES (?)');
    expect(queries[0].method).toBe('insert');
  });

  it('refuses a nameless conflict target', async () => {
    useRecorder();

    await expect(Article.upsert({ slug: 'a' }, [])).rejects.toThrow('The unique columns must not be empty.');
  });
});

describe('Ensemble – increment and decrement on the builder', () => {
  it('moves several columns in one bound statement', async () => {
    useRecorder({ update: 3 });

    const affected = await Article.query().incrementEach({ views: 2, score: 5 }, { title: 'Bumped' });

    expect(affected).toBe(3);
    expect(queries[0].sql).toBe(
      'UPDATE "articles" SET "views" = "views" + ?, "score" = "score" + ?, "updated_at" = ?, "title" = ?'
    );
    expect(queries[0].bindings).toHaveLength(4);
    expect(queries[0].bindings[0]).toBe(2);
    expect(queries[0].bindings[1]).toBe(5);
    expect(queries[0].bindings[2]).toBeInstanceOf(Date);
    expect(queries[0].bindings[3]).toBe('Bumped');
  });

  it('decrements with the other operator and stamps the same clock', async () => {
    useRecorder({ update: 1 });

    await Article.query().where('slug', '=', 'a').decrementEach({ views: 1 });

    expect(queries[0].sql).toBe('UPDATE "articles" SET "views" = "views" - ?, "updated_at" = ? WHERE "slug" = ?');
    expect(queries[0].bindings[2]).toBe('a');
  });

  it('does not stamp a model without timestamps', async () => {
    useRecorder({ update: 1 });

    await User.query().increment('votes', 4);

    expect(queries[0].sql).toBe('UPDATE "users" SET "votes" = "votes" + ?');
    expect(queries[0].bindings).toEqual([4]);
  });

  it('the model moves several of its own columns at once', async () => {
    useRecorder({ update: 1 });

    const article = persisted(new Article({ id: 1, views: 2, score: 1 }, true));
    article.setAttribute('title', 'Pending');

    await article.incrementEach({ views: 3, score: 10 });

    expect(article.getAttribute('views')).toBe(5);
    expect(article.getAttribute('score')).toBe(11);
    expect(queries[0].sql).toBe(
      'UPDATE "articles" SET "views" = "views" + ?, "score" = "score" + ?, "updated_at" = ? WHERE "id" = ?'
    );
    expect(queries[0].bindings).toEqual([3, 10, article.getAttribute('updated_at'), 1]);
    // The columns it wrote stop being dirty; the edit nobody asked for stays.
    expect(article.isDirty('title')).toBe(true);
    expect(article.isDirty('views')).toBe(false);
    expect(article.getChanges()['views']).toBe(5);
  });

  it('rejects a non-numeric amount and a positional list', async () => {
    useRecorder({ update: 1 });

    await expect(Article.query().incrementEach({ views: 'many' as any })).rejects.toThrow(
      "Non-numeric value passed as increment amount for column: 'views'."
    );
    await expect(Article.query().incrementEach([['views', 2]] as any)).rejects.toThrow(
      'Non-associative array passed to incrementEach method.'
    );
    await expect(Article.query().decrementEach({ views: NaN })).rejects.toThrow(
      "Non-numeric value passed as decrement amount for column: 'views'."
    );
    expect(queries).toHaveLength(0);
  });
});

describe('Ensemble – updateOrInsert', () => {
  it('inserts when the lookup finds nothing', async () => {
    useRecorder({ select: [{ aggregate: 0 }], insert: true });

    expect(await User.query().updateOrInsert({ email: 'ada@example.com' }, { name: 'Ada' })).toBe(true);

    expect(queries[0].sql).toContain('COUNT(*)');
    expect(queries[0].bindings).toEqual(['ada@example.com']);
    expect(queries[1].sql).toBe('INSERT INTO "users" ("email", "name") VALUES (?, ?)');
    expect(queries[1].bindings).toEqual(['ada@example.com', 'Ada']);
  });

  it('updates exactly one matching row when the lookup hits', async () => {
    useRecorder({ select: [{ aggregate: 1 }], update: 1 });

    expect(await User.query().updateOrInsert({ email: 'ada@example.com' }, { name: 'Augusta' })).toBe(true);

    // The limit the caller asks for is dialect business: SQLite has no UPDATE
    // LIMIT, so the grammar drops it and the statement stays a single write.
    expect(queries[1].sql).toBe('UPDATE "users" SET "name" = ? WHERE "email" = ?');
    expect(queries[1].bindings).toEqual(['Augusta', 'ada@example.com']);
  });

  it('a hit with nothing to write is a no-op', async () => {
    useRecorder({ select: [{ aggregate: 2 }] });

    expect(await User.query().updateOrInsert({ email: 'ada@example.com' })).toBe(true);
    expect(queries).toHaveLength(1);
  });
});

// ===========================================================================
// or-fail variants and force destroy
// ===========================================================================

describe('Ensemble – deleteOrFail and forceDestroy', () => {
  it('deleteOrFail wraps the delete in a transaction', async () => {
    useRecorder({ delete: 1 });

    expect(await persisted(new User({ id: 1 }, true)).deleteOrFail()).toBe(true);

    expect(adapter.beginTransaction).toHaveBeenCalledTimes(1);
    expect(adapter.commit).toHaveBeenCalledTimes(1);
    expect(adapter.rollback).not.toHaveBeenCalled();
    expect(queries.map((query) => query.method)).toEqual(['delete']);
  });

  it('deleteOrFail rolls back a delete cancelled by an event', async () => {
    useRecorder({ delete: 1 });
    User.observe({ deleting: () => false });

    await expect(persisted(new User({ id: 1 }, true)).deleteOrFail()).rejects.toThrow('cancelled by a model event');

    expect(adapter.rollback).toHaveBeenCalledTimes(1);
    expect(queries.filter((query) => query.method === 'delete')).toHaveLength(0);
  });

  it('forceDestroy loads every keyed row and deletes it hard', async () => {
    useRecorder({ select: [row({ id: 1, name: 'Ada' })], delete: 1 });

    const deleted = await User.forceDestroy(1, [2, 3]);

    expect(deleted).toBe(1);
    expect(queries[0].sql).toBe('SELECT * FROM "users" WHERE "id" IN (?, ?, ?)');
    expect(queries[0].bindings).toEqual([1, 2, 3]);
    expect(queries[1].method).toBe('delete');
  });
});

// ===========================================================================
// Touch windows and savepoints
// ===========================================================================

describe('Ensemble – touch suppression', () => {
  it('the chaperone touch stamps the owner and the window skips it', async () => {
    useRecorder({ update: 1 });

    const pet = persisted(new Pet({ id: 1, person_id: 1, name: 'Rex' }, true));
    await pet.person(); // resolve once to register the chaperone

    await pet.update({ name: 'Rexy' });

    // The child's own save plus the raw stamp on the owner's row.
    const ownerTouch = queries.filter((query) => query.sql.startsWith('UPDATE "people"'));
    expect(ownerTouch).toHaveLength(1);
    expect(ownerTouch[0].sql).toBe('UPDATE "people" SET "updated_at" = ? WHERE "id" = ?');

    queries.length = 0;
    await Person.withoutTouching(async () => {
      expect(Person.isIgnoringTouch()).toBe(true);
      expect(Pet.isIgnoringTouch()).toBe(false);

      await pet.update({ name: 'Quiet' });
    });

    expect(queries.some((query) => query.sql.startsWith('UPDATE "people"'))).toBe(false);
    expect(queries.some((query) => query.sql.startsWith('UPDATE "pets"'))).toBe(true);
    expect(Person.isIgnoringTouch()).toBe(false);

    // The window restores the touch even when the callback fails.
    queries.length = 0;
    await expect(
      Person.withoutTouching(async () => {
        await pet.update({ name: 'Storm' });
        throw new Error('mid-window');
      })
    ).rejects.toThrow('mid-window');

    expect(Person.isIgnoringTouch()).toBe(false);

    queries.length = 0;
    await pet.update({ name: 'Again' });
    expect(queries.some((query) => query.sql.startsWith('UPDATE "people"'))).toBe(true);
  });

  it('withoutTouchingOn opens the window for several classes at once', async () => {
    useRecorder({ update: 1 });

    const pet = persisted(new Pet({ id: 1, person_id: 1, name: 'Rex' }, true));
    await pet.person();

    await Ensemble.withoutTouchingOn([Person, Pet], async () => {
      expect(Person.isIgnoringTouch()).toBe(true);
      expect(Pet.isIgnoringTouch()).toBe(true);

      await pet.update({ name: 'Still' });
    });

    expect(queries.some((query) => query.sql.startsWith('UPDATE "people"'))).toBe(false);
  });

  it('isIgnoringTouch reports the no-clock case the way Laravel does', async () => {
    useRecorder();

    // Person has a clock; User has timestamps off and so always ignores.
    expect(Person.isIgnoringTouch()).toBe(false);
    expect(User.isIgnoringTouch()).toBe(true);
  });
});

describe('Ensemble – withSavepointIfNeeded', () => {
  it('runs the scope plainly outside a transaction', async () => {
    useRecorder({ insert: 1 });

    const result = await User.query().withSavepointIfNeeded(() => 'plain');

    expect(result).toBe('plain');
    expect(adapter.beginTransaction).not.toHaveBeenCalled();
  });

  it('opens a savepoint inside a transaction and unwinds only the inner work', async () => {
    useRecorder({ insert: 1 });

    const connection = manager.connection();

    await connection.transaction(async () => {
      expect(connection.getTransactionLevel()).toBe(1);

      await expect(
        User.query().withSavepointIfNeeded(async () => {
          expect(connection.getTransactionLevel()).toBe(2);
          await User.create({ name: 'Inner' });
          throw new Error('inner refused');
        })
      ).rejects.toThrow('inner refused');

      expect(connection.getTransactionLevel()).toBe(1);
    });

    expect(connection.getTransactionLevel()).toBe(0);
    // Outer BEGIN plus the savepoint's BEGIN; the inner window unwinds with a
    // rollback, so only the outer transaction ever commits.
    expect(adapter.beginTransaction).toHaveBeenCalledTimes(2);
    expect(adapter.commit).toHaveBeenCalledTimes(1);
    expect(adapter.rollback).toHaveBeenCalledTimes(1);
  });

  it('createOrFirst runs its insert through the savepoint when one is open', async () => {
    useRecorder({ insert: 4 });

    const connection = manager.connection();

    await connection.transaction(async () => {
      const created = await User.createOrFirst({ email: 'ada@example.com' }, { name: 'Ada' });
      expect(created.getKey()).toBe(4);
    });

    // The outer transaction's BEGIN, then the savepoint the create rode in.
    expect(adapter.beginTransaction).toHaveBeenCalledTimes(2);
    expect(queries.filter((query) => query.method === 'select')).toHaveLength(0);
  });
});

// ===========================================================================
// Accessors the write API keys on
// ===========================================================================

describe('Ensemble – key, table, and connection accessors', () => {
  it('the qualified key names the table it lives on', () => {
    useRecorder();

    const user = new User();

    expect(user.getKeyName()).toBe('id');
    expect(user.setKeyName('uuid').getKeyName()).toBe('uuid');
    expect(user.getQualifiedKeyName()).toBe('users.uuid');
  });

  it('setTable redirects the statements the model writes', async () => {
    useRecorder({ insert: 1 });

    /** Declares no table of its own, so `setTable()` is what decides. */
    class Nomad extends Ensemble {
      static fillable: string[] = ['name'];
      protected timestamps: boolean = false;
    }

    const nomad = new Nomad();
    nomad.setTable('accounts');
    nomad.forceFill({ name: 'Ada' });
    await nomad.save();

    expect(queries[0].sql).toContain('INSERT INTO "accounts"');
  });

  it('setConnection names the handle the model resolves through', () => {
    useRecorder();

    const user = new User();

    expect(user.getConnectionName()).toBeUndefined();
    expect(user.setConnection('test').getConnectionName()).toBe('test');
    expect(user.getConnection()).toBe(manager.connection('test'));
  });

  it('incrementing decides who owns the key on insert', async () => {
    useRecorder({ insert: 9 });

    const user = new User();
    user.forceFill({ id: 'ada', name: 'Ada' });

    expect(user.getIncrementing()).toBe(true);
    user.setIncrementing(false);
    expect(user.getIncrementing()).toBe(false);

    await user.save();

    // The sequence's answer (9) is ignored: the caller named the row.
    expect(user.getKey()).toBe('ada');
    expect(queries[0].sql).toBe('INSERT INTO "users" ("id", "name") VALUES (?, ?)');
  });

  it('forceFill lands a guarded attribute in the insert', async () => {
    useRecorder({ insert: 1 });

    const account = new Account();
    account.forceFill({ name: 'Ada', is_admin: true });
    await account.save();

    expect(queries[0].sql).toBe('INSERT INTO "accounts" ("name", "is_admin") VALUES (?, ?)');
    // Back under the lists: the same key is refused again next time.
    expect(new Account().fill({ is_admin: true }).getAttribute('is_admin')).toBeUndefined();
  });
});

describe('EnsembleBuilder – model surface', () => {
  it('exposes the model it queries', () => {
    useRecorder();

    const query = User.query();

    expect(query.getModel()).toBeInstanceOf(User);
    expect(query.getModel().getQualifiedKeyName()).toBe('users.id');
  });

  it('the local-scope proxy leaves the new write methods alone', () => {
    useRecorder();

    const query = User.query() as any;

    for (const method of [
      'firstOrCreate',
      'createOrFirst',
      'updateOrCreate',
      'incrementOrCreate',
      'firstOrNew',
      'upsert',
      'incrementEach',
      'decrementEach',
      'withSavepointIfNeeded',
      'forceCreateQuietly',
    ]) {
      expect(typeof query[method], method).toBe('function');
    }
  });
});
