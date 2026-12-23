/**
 * Pivot behaviour against a real SQLite database
 *
 * The attach/detach/sync/toggle/update round-trips promised by the ticket,
 * run end to end: pivot attributes come back readable through the `pivot`
 * relation, custom pivot classes apply casts and fire events, timestamps land
 * on the pivot table, morph pivots keep each parent type's rows apart,
 * soft-deleting pivots detach to trash and restore from it, and every change
 * summary reports the ids Laravel would report.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { BelongsToMany } from '@/Database/Ensemble/Relations/BelongsToMany';
import { MorphMap } from '@/Database/Ensemble/Relations/MorphMap';
import { MorphPivot } from '@/Database/Ensemble/Relations/MorphPivot';
import { MorphToMany } from '@/Database/Ensemble/Relations/MorphToMany';
import { Pivot } from '@/Database/Ensemble/Relations/Pivot';
import { hasBetterSqlite } from './support';

const WITH_BETTER_SQLITE = await hasBetterSqlite();

const SCHEMA = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE role_user (
    user_id INTEGER NOT NULL,
    role_id INTEGER NOT NULL,
    expires_at TEXT,
    created_at TEXT,
    updated_at TEXT,
    UNIQUE (user_id, role_id)
  );
  CREATE TABLE staff (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE staff_role (
    staff_id INTEGER NOT NULL,
    role_id INTEGER NOT NULL,
    level TEXT,
    expires_at TEXT,
    created_at TEXT,
    updated_at TEXT,
    deleted_at TEXT
  );
  CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE taggables (
    tag_id INTEGER NOT NULL,
    taggable_id INTEGER NOT NULL,
    taggable_type TEXT NOT NULL
  );
  CREATE TABLE authors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE author_book (
    author_id INTEGER NOT NULL,
    book_id INTEGER NOT NULL
  );
`;

// ---------------------------------------------------------------------------
// Pivot classes
// ---------------------------------------------------------------------------

/** A custom pivot class with a cast, the way apps annotate pivot columns */
class GrantPivot extends Pivot {
  static casts: Record<string, any> = { expires_at: 'datetime' };
}

/** A plain custom pivot class, used to watch its model events */
class AuditGrant extends Pivot {}

/** A soft-deleting pivot: detach trashes the row, restore revives it */
class TrashedGrant extends Pivot {
  static softDeletes = true;
}

// ---------------------------------------------------------------------------
// Test models
// ---------------------------------------------------------------------------

class Role extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'roles';
  }
}

class User extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'users';
  }

  roles(): BelongsToMany<Role, any> {
    return this.belongsToMany(Role, 'role_user', 'user_id', 'role_id').withPivot('expires_at').withTimestamps();
  }
}

class Staff extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'staff';
  }

  grants(): BelongsToMany<Role, any> {
    return this.belongsToMany(Role, 'staff_role', 'staff_id', 'role_id')
      .withPivot('level')
      .using(AuditGrant)
      .withTimestamps();
  }

  castGrants(): BelongsToMany<Role, any> {
    return this.belongsToMany(Role, 'staff_role', 'staff_id', 'role_id')
      .withPivot('level', 'expires_at')
      .using(GrantPivot)
      .as('grant');
  }
}

class SoftStaff extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'staff';
  }

  roles(): BelongsToMany<Role, any> {
    return this.belongsToMany(Role, 'staff_role', 'staff_id', 'role_id').using(TrashedGrant);
  }
}

class Post extends Ensemble {
  static fillable: string[] = ['title'];

  getTable(): string {
    return 'posts';
  }

  tags(): MorphToMany<Tag, any> {
    return this.morphToMany(Tag, 'taggable');
  }
}

class Video extends Ensemble {
  static fillable: string[] = ['title'];

  getTable(): string {
    return 'videos';
  }

  tags(): MorphToMany<Tag, any> {
    return this.morphToMany(Tag, 'taggable');
  }
}

class Tag extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'tags';
  }

  posts(): MorphToMany<Post, any> {
    // The inverse keys name the pivot columns this way: the related (post)
    // side is the morphable id, the parent side is the tag column.
    return this.morphedByMany(Post, 'taggable', 'taggables', 'taggable_id', 'tag_id');
  }
}

class Author extends Ensemble {
  static fillable: string[] = ['name'];
  static touches = ['books'];

  getTable(): string {
    return 'authors';
  }

  books(): BelongsToMany<Book, any> {
    return this.belongsToMany(Book, 'author_book', 'author_id', 'book_id', 'id', 'id', 'books');
  }
}

class Book extends Ensemble {
  static fillable: string[] = ['title'];
  static touches = ['authors'];

  getTable(): string {
    return 'books';
  }

  authors(): BelongsToMany<Author, any> {
    return this.belongsToMany(Author, 'author_book', 'book_id', 'author_id');
  }
}

describe.skipIf(!WITH_BETTER_SQLITE)('pivot and morph pivot (better-sqlite3)', () => {
  let adapter: DrizzleAdapter;
  let manager: DatabaseManager;

  beforeEach(async () => {
    adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
    await adapter.connect();

    for (const statement of SCHEMA.split(';').filter((s) => s.trim() !== '')) {
      await adapter.query(statement);
    }

    manager = new DatabaseManager({
      default: 'main',
      connections: {
        main: { adapter: 'drizzle', driver: 'better-sqlite3', database: ':memory:' },
      },
    });
    manager.registerAdapter('drizzle', () => adapter);
    Ensemble.setConnectionResolver(manager);

    MorphMap.set({ post: Post, video: Video, tag: Tag });
  });

  afterEach(async () => {
    AuditGrant.forgetObservers();
    await adapter.disconnect();
    MorphMap.clear();
  });

  const connection = () => manager.connection();
  const names = (roles: Ensemble[]) => roles.map((role) => role.getAttribute('name')).sort();

  /** A user plus the Admin/Editor/Viewer roles, nothing attached */
  async function seed(): Promise<{ user: User; admin: Role; editor: Role; viewer: Role }> {
    const user = await User.create({ name: 'Ada' });
    const admin = await Role.create({ name: 'Admin' });
    const editor = await Role.create({ name: 'Editor' });
    const viewer = await Role.create({ name: 'Viewer' });

    return { user, admin, editor, viewer };
  }

  // -------------------------------------------------------------------------
  // attach and the pivot accessor
  // -------------------------------------------------------------------------

  it('reads pivot attributes back from an attach through role.pivot', async () => {
    const { user, admin, editor } = await seed();

    const attached = await user
      .roles()
      .attach([admin.getKey(), editor.getKey()], { expires_at: '2027-01-01 00:00:00' });

    expect(attached).toBe(2);

    const roles = await user.roles().getResults();
    expect(names(roles)).toEqual(['Admin', 'Editor']);

    for (const role of roles) {
      const pivot = role.getRelation('pivot');

      expect(pivot).toBeInstanceOf(Pivot);
      expect(pivot.getAttribute('expires_at')).toBe('2027-01-01 00:00:00');
      expect(pivot.getAttribute('user_id')).toBe(user.getKey());
      expect(pivot.getAttribute('role_id')).toBe(role.getKey());
      expect(role.getAttributes()).not.toHaveProperty('pivot_expires_at');
    }
  });

  it('serializes the pivot under its accessor next to the model attributes', async () => {
    const { user, admin } = await seed();

    await user.roles().attach(admin.getKey(), { expires_at: 'someday' });

    const [role] = await user.roles().getResults();
    const object = role.toObject();

    expect(object.name).toBe('Admin');
    expect(object.pivot.expires_at).toBe('someday');
    expect(object.pivot.user_id).toBe(user.getKey());
  });

  it('reads a custom pivot class back with its casts applied', async () => {
    const staff = await Staff.create({ name: 'Grace' });
    const admin = await Role.create({ name: 'Admin' });

    await staff.castGrants().attach(admin.getKey(), { level: 'full', expires_at: '2027-06-01 00:00:00' });

    const [role] = await staff.castGrants().getResults();
    const grant = role.getRelation('grant');

    expect(grant).toBeInstanceOf(GrantPivot);
    expect(grant.getAttribute('level')).toBe('full');
    expect(grant.getAttribute('expires_at')).toBeInstanceOf(Date);
  });

  it('fills pivot timestamps when the relation declares them', async () => {
    const { user, admin } = await seed();

    await user.roles().attach(admin.getKey());

    const [role] = await user.roles().getResults();
    const pivot = role.getRelation('pivot');

    expect(pivot.getAttribute('created_at')).toBeTruthy();
    expect(pivot.getAttribute('updated_at')).toBeTruthy();
  });

  it('collapses duplicate ids against the unique pivot key instead of failing', async () => {
    const { user, admin } = await seed();

    await user.roles().attach([admin.getKey(), admin.getKey()]);

    expect(await connection().table('role_user').count()).toBe(1);
  });

  it('detach reports affected rows and only removes the listed ids', async () => {
    const { user, admin, editor } = await seed();

    await user.roles().attach([admin.getKey(), editor.getKey()]);

    expect(await user.roles().detach([admin.getKey()])).toBe(1);
    expect(names(await user.roles().getResults())).toEqual(['Editor']);

    expect(await user.roles().detach()).toBe(1);
    expect(await user.roles().getResults()).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // sync
  // -------------------------------------------------------------------------

  it('sync returns attached/detached/updated and preserves extra pivot values', async () => {
    const { user, admin, editor, viewer } = await seed();

    await user.roles().attach(admin.getKey(), { expires_at: 'keep-me' });

    let changes = await user.roles().sync({
      [String(admin.getKey())]: {},
      [String(editor.getKey())]: { expires_at: 'new-role' },
    });

    expect(changes).toEqual({ attached: [editor.getKey()], detached: [], updated: [] });

    const byName = Object.fromEntries((await user.roles().getResults()).map((r) => [r.getAttribute('name'), r]));

    expect(byName.Admin.getRelation('pivot').getAttribute('expires_at')).toBe('keep-me');
    expect(byName.Editor.getRelation('pivot').getAttribute('expires_at')).toBe('new-role');

    changes = await user.roles().sync({
      [String(editor.getKey())]: { expires_at: 'extended' },
      [String(viewer.getKey())]: { expires_at: 'just-in' },
    });

    expect(changes).toEqual({ attached: [viewer.getKey()], detached: [admin.getKey()], updated: [editor.getKey()] });

    const after = await user.roles().getResults();
    expect(names(after)).toEqual(['Editor', 'Viewer']);
    expect(
      after
        .find((role) => role.getAttribute('name') === 'Editor')!
        .getRelation('pivot')
        .getAttribute('expires_at')
    ).toBe('extended');
  });

  it('syncWithoutDetaching adds without dropping, syncWithPivotValues shares values', async () => {
    const { user, admin, editor } = await seed();

    await user.roles().attach(admin.getKey());

    const added = await user.roles().syncWithoutDetaching([editor.getKey()]);
    expect(added.attached).toEqual([editor.getKey()]);
    expect(added.detached).toEqual([]);
    expect(names(await user.roles().getResults())).toEqual(['Admin', 'Editor']);

    const replaced = await user.roles().syncWithPivotValues([admin.getKey()], { expires_at: 'shared' });
    expect(replaced).toEqual({ attached: [], detached: [editor.getKey()], updated: [admin.getKey()] });

    const [role] = await user.roles().getResults();
    expect(role.getAttribute('name')).toBe('Admin');
    expect(role.getRelation('pivot').getAttribute('expires_at')).toBe('shared');
  });

  it('sync([]) detaches everything while syncWithoutDetaching([]) does nothing', async () => {
    const { user, admin } = await seed();

    await user.roles().attach(admin.getKey());

    const cleared = await user.roles().sync([]);
    expect(cleared.detached).toEqual([admin.getKey()]);
    expect(await connection().table('role_user').count()).toBe(0);

    await user.roles().attach(admin.getKey());

    const kept = await user.roles().syncWithoutDetaching([]);
    expect(kept).toEqual({ attached: [], detached: [], updated: [] });
    expect(await connection().table('role_user').count()).toBe(1);
  });

  // -------------------------------------------------------------------------
  // toggle and updateExistingPivot
  // -------------------------------------------------------------------------

  it('toggle detaches present rows and attaches missing ones', async () => {
    const { user, admin, editor, viewer } = await seed();

    await user.roles().attach([admin.getKey(), editor.getKey()]);

    const changes = await user.roles().toggle([admin.getKey(), viewer.getKey()]);

    expect(changes).toEqual({ attached: [viewer.getKey()], detached: [admin.getKey()] });
    expect(names(await user.roles().getResults())).toEqual(['Editor', 'Viewer']);
  });

  it('toggle with records attaches pivot values and detaches existing rows', async () => {
    const { user, admin, editor } = await seed();

    await user.roles().attach(admin.getKey());

    const changes = await user.roles().toggle({
      [String(admin.getKey())]: {},
      [String(editor.getKey())]: { expires_at: 'toggled' },
    });

    expect(changes).toEqual({ attached: [editor.getKey()], detached: [admin.getKey()] });

    const roles = await user.roles().getResults();
    expect(names(roles)).toEqual(['Editor']);
    expect(roles[0].getRelation('pivot').getAttribute('expires_at')).toBe('toggled');
  });

  it('updateExistingPivot changes existing rows and reports missing ones as zero', async () => {
    const { user, admin, editor } = await seed();

    await user.roles().attach([admin.getKey(), editor.getKey()]);

    // Start from a known blank so the timestamp move is observable
    await connection().table('role_user').where('role_id', '=', admin.getKey()).update({ updated_at: null });

    const affected = await user.roles().updateExistingPivot(admin.getKey(), { expires_at: 'extended' });
    expect(affected).toBe(1);

    const after = await connection().table('role_user').where('role_id', '=', admin.getKey()).first();
    expect(after.expires_at).toBe('extended');
    expect(after.updated_at).toBeTruthy();

    // Only the named pair changed
    const untouched = await connection().table('role_user').where('role_id', '=', editor.getKey()).first();
    expect(untouched.expires_at).toBeNull();
  });

  it('updateExistingPivot on a row that is not attached reports zero', async () => {
    const { user, admin } = await seed();

    expect(await user.roles().updateExistingPivot(admin.getKey(), { expires_at: 'orphan' })).toBe(0);
  });

  it('custom pivot classes fire model events and skip no-op writes', async () => {
    const events: string[] = [];

    AuditGrant.observe({
      creating: () => events.push('creating'),
      created: () => events.push('created'),
      updating: () => events.push('updating'),
      updated: () => events.push('updated'),
      deleting: () => events.push('deleting'),
      deleted: () => events.push('deleted'),
    });

    const staff = await Staff.create({ name: 'Grace' });
    const admin = await Role.create({ name: 'Admin' });

    await staff.grants().attach(admin.getKey(), { level: 'junior' });
    expect(events).toEqual(['creating', 'created']);

    expect(await staff.grants().updateExistingPivot(admin.getKey(), { level: 'senior' })).toBe(1);
    expect(events).toContain('updated');

    // The same values again: nothing is dirty, nothing is written
    expect(await staff.grants().updateExistingPivot(admin.getKey(), { level: 'senior' })).toBe(0);

    const stored = await connection().table('staff_role').where('staff_id', '=', staff.getKey()).first();
    expect(stored.level).toBe('senior');
    expect(stored.created_at).toBeTruthy();

    expect(await staff.grants().detach([admin.getKey()])).toBe(1);
    expect(events).toContain('deleted');
  });

  it('a soft-deleting pivot class detaches to trash and restores from it', async () => {
    const staff = await SoftStaff.create({ name: 'Grace' });
    const admin = await Role.create({ name: 'Admin' });

    await staff.roles().attach(admin.getKey());

    expect(await staff.roles().detach([admin.getKey()])).toBe(1);

    // The row survives, trashed
    const rows = await connection().table('staff_role').get();
    expect(rows).toHaveLength(1);
    expect(rows[0].deleted_at).toBeTruthy();

    // Detaching a trashed row affects nothing
    expect(await staff.roles().detach([admin.getKey()])).toBe(0);

    // ...and it comes back
    expect(await staff.roles().restoreExistingPivot([admin.getKey()])).toBe(1);

    const revived = await connection().table('staff_role').get();
    expect(revived[0].deleted_at).toBeNull();
  });

  // -------------------------------------------------------------------------
  // pivot queries
  // -------------------------------------------------------------------------

  it('wherePivot, wherePivotIn and wherePivotNull constrain reads unambiguously', async () => {
    const { user, admin, editor, viewer } = await seed();

    await user.roles().attach({
      [String(admin.getKey())]: { expires_at: 'soon' },
      [String(editor.getKey())]: { expires_at: 'later' },
      [String(viewer.getKey())]: {},
    });

    const exact = await user.roles().wherePivot('expires_at', 'soon').getResults();
    expect(names(exact)).toEqual(['Admin']);

    const inSet = await user.roles().wherePivotIn('expires_at', ['soon', 'later']).getResults();
    expect(names(inSet)).toEqual(['Admin', 'Editor']);

    const open = await user.roles().wherePivotNull('expires_at').getResults();
    expect(names(open)).toEqual(['Viewer']);

    const either = await user.roles().wherePivot('expires_at', 'soon').orWherePivot('expires_at', 'later').getResults();
    expect(names(either)).toEqual(['Admin', 'Editor']);
  });

  it('pivot restrictions also narrow detach, keeping other rows', async () => {
    const { user, admin, editor } = await seed();

    await user.roles().attach({
      [String(admin.getKey())]: { expires_at: 'gone' },
      [String(editor.getKey())]: { expires_at: 'kept' },
    });

    await user.roles().wherePivot('expires_at', 'gone').detach();

    const [remaining] = await user.roles().getResults();
    expect(remaining.getAttribute('name')).toBe('Editor');
  });

  it('orders results by pivot columns', async () => {
    const { user, admin, editor, viewer } = await seed();

    await user.roles().attach({
      [String(admin.getKey())]: { expires_at: 'c' },
      [String(editor.getKey())]: { expires_at: 'a' },
      [String(viewer.getKey())]: { expires_at: 'b' },
    });

    const ascending = await user.roles().orderByPivot('expires_at').getResults();
    expect(ascending.map((role: Role) => role.getAttribute('name'))).toEqual(['Editor', 'Viewer', 'Admin']);

    const descending = await user.roles().orderByPivotDesc('expires_at').getResults();
    expect(descending.map((role: Role) => role.getAttribute('name'))).toEqual(['Admin', 'Viewer', 'Editor']);
  });

  it('hydrates pivots through eager loads too', async () => {
    const { user, admin } = await seed();

    await user.roles().attach(admin.getKey(), { expires_at: 'eager' });

    const users = await User.query().with('roles').get();
    const roles = users[0].getRelation('roles');

    expect(roles).toHaveLength(1);
    expect(roles[0].getRelation('pivot')).toBeInstanceOf(Pivot);
    expect(roles[0].getRelation('pivot').getAttribute('expires_at')).toBe('eager');
  });

  // -------------------------------------------------------------------------
  // morph pivots
  // -------------------------------------------------------------------------

  it('MorphPivot writes and reads the morph type for polymorphic relations', async () => {
    const post = await Post.create({ title: 'Hello' });
    const video = await Video.create({ title: 'Launch' });
    const tag = await Tag.create({ name: 'news' });

    await post.tags().attach([tag.getKey()]);
    await video.tags().attach([tag.getKey()]);

    const rows = await connection().table('taggables').get();
    expect(rows.map((row: any) => row.taggable_type).sort()).toEqual(['post', 'video']);

    const [attached] = await post.tags().getResults();
    const pivot = attached.getRelation('pivot');

    expect(pivot).toBeInstanceOf(MorphPivot);
    expect(pivot.getMorphType()).toBe('taggable_type');
    expect(pivot.getMorphClassValue()).toBe('post');
    expect(pivot.getAttribute('taggable_type')).toBe('post');
    expect(pivot.getAttribute('tag_id')).toBe(tag.getKey());
    expect(pivot.getAttribute('taggable_id')).toBe(post.getKey());
  });

  it('morph detach only removes the parent type sharing the table', async () => {
    const post = await Post.create({ title: 'Hello' });
    const video = await Video.create({ title: 'Launch' });
    const tag = await Tag.create({ name: 'news' });

    await post.tags().attach([tag.getKey()]);
    await video.tags().attach([tag.getKey()]);

    expect(await post.tags().detach([tag.getKey()])).toBe(1);

    expect(await post.tags().getResults()).toHaveLength(0);
    expect(await video.tags().getResults()).toHaveLength(1);

    const rows = await connection().table('taggables').get();
    expect(rows).toHaveLength(1);
    expect(rows[0].taggable_type).toBe('video');
  });

  it('morph sync reports changes and the inverse relation reads through the pivot', async () => {
    const post = await Post.create({ title: 'Hello' });
    const tag = await Tag.create({ name: 'news' });
    const other = await Tag.create({ name: 'tech' });

    await post.tags().attach([tag.getKey(), other.getKey()]);

    const changes = await post.tags().sync([tag.getKey()]);
    expect(changes).toEqual({ attached: [], detached: [other.getKey()], updated: [] });

    const [readable] = await tag.posts().getResults();
    expect(readable.getAttribute('title')).toBe('Hello');

    const pivot = readable.getRelation('pivot');
    expect(pivot).toBeInstanceOf(MorphPivot);
    expect(pivot.getAttribute('taggable_type')).toBe('post');
  });

  // -------------------------------------------------------------------------
  // touchIfTouching
  // -------------------------------------------------------------------------

  it('touchIfTouching moves the timestamps both sides declare', async () => {
    const author = await Author.create({ name: 'Ada' });
    const book = await Book.create({ title: 'Dune' });

    await connection().table('authors').where('id', '=', author.getKey()).update({ updated_at: null });
    await connection().table('books').where('id', '=', book.getKey()).update({ updated_at: null });

    await author.books().attach(book.getKey());

    const freshAuthor = await connection().table('authors').where('id', '=', author.getKey()).first();
    const freshBook = await connection().table('books').where('id', '=', book.getKey()).first();

    // Author declares `touches = ['books']` so the related rows move; Book
    // declares the inverse relation name so the parent moves too.
    expect(freshAuthor.updated_at).toBeTruthy();
    expect(freshBook.updated_at).toBeTruthy();
  });

  it('writes made with touch disabled leave both clocks alone', async () => {
    const author = await Author.create({ name: 'Ada' });
    const book = await Book.create({ title: 'Dune' });

    await connection().table('authors').where('id', '=', author.getKey()).update({ updated_at: null });
    await connection().table('books').where('id', '=', book.getKey()).update({ updated_at: null });

    await author.books().attach(book.getKey(), {}, false);

    const freshAuthor = await connection().table('authors').where('id', '=', author.getKey()).first();
    const freshBook = await connection().table('books').where('id', '=', book.getKey()).first();

    expect(freshAuthor.updated_at).toBeNull();
    expect(freshBook.updated_at).toBeNull();
  });
});
