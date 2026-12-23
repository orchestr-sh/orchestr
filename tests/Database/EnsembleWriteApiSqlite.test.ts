/**
 * Ensemble write and lifecycle API against a real SQLite database
 *
 * The unit suite pins the compiled statements; this one settles what only a
 * real driver can: a unique index deciding a race, an upsert keeping the row's
 * own creation clock, a savepoint unwinding one write inside an open
 * transaction, and quiet variants leaving the database (and its errors) alone
 * while the room stays silent.
 *
 * better-sqlite3 is an optional dependency (and needs a native build), so the
 * integration suite only runs when the driver is actually installed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { WITH_BETTER_SQLITE } from './support';

const SCHEMA = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    email TEXT UNIQUE,
    role TEXT DEFAULT 'reader',
    votes INTEGER DEFAULT 0,
    views INTEGER DEFAULT 0,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    body TEXT,
    deleted_at TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE counters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT UNIQUE,
    label TEXT,
    count INTEGER DEFAULT 0,
    extra INTEGER DEFAULT 0,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE teams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER,
    name TEXT,
    created_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE tickets (
    id TEXT PRIMARY KEY,
    label TEXT,
    created_at TEXT,
    updated_at TEXT
  );
`;

class User extends Ensemble {
  static fillable: string[] = ['name', 'email', 'votes', 'views'];

  getTable(): string {
    return 'users';
  }
}

class Note extends Ensemble {
  static softDeletes = true;
  static fillable: string[] = ['body'];

  getTable(): string {
    return 'notes';
  }
}

class Counter extends Ensemble {
  static fillable: string[] = ['key', 'label', 'count', 'extra'];

  getTable(): string {
    return 'counters';
  }
}

class Team extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'teams';
  }
}

class Member extends Ensemble {
  static fillable: string[] = ['team_id', 'name'];

  getTable(): string {
    return 'members';
  }

  team() {
    return this.belongsTo(Team, 'team_id', undefined, 'team').chaperone();
  }
}

/** A model whose rows are named by hand rather than by a sequence. */
class Ticket extends Ensemble {
  static fillable: string[] = ['id', 'label'];
  protected primaryKey: string = 'id';

  getTable(): string {
    return 'tickets';
  }
}

/** Declares no table of its own, so `setTable()` decides where writes go. */
class Loose extends Ensemble {
  static fillable: string[] = ['body'];
}

/** A fillable column the table does not have: a failure no index caused. */
class Phantom extends Ensemble {
  static fillable: string[] = ['ghost'];

  getTable(): string {
    return 'teams';
  }
}

let adapter: DrizzleAdapter;
let manager: DatabaseManager;

/**
 * Every statement the suite runs, in order.
 *
 * The query builder executes through the adapter rather than the connection's
 * logged raw methods, so the count that proves "one statement" wraps the
 * adapter the models resolve to.
 */
let statements: string[] = [];

function trackStatements(): void {
  statements = [];

  const originalUpdate = adapter.update.bind(adapter);
  const originalSelect = adapter.select.bind(adapter);
  const originalInsert = adapter.insert.bind(adapter);

  (adapter as any).update = async (sql: string, bindings?: any[]) => {
    statements.push(sql);
    return originalUpdate(sql, bindings);
  };
  (adapter as any).select = async (sql: string, bindings?: any[]) => {
    statements.push(sql);
    return originalSelect(sql, bindings);
  };
  (adapter as any).insert = async (sql: string, bindings?: any[]) => {
    statements.push(sql);
    return originalInsert(sql, bindings);
  };
}

async function count(table: string): Promise<number> {
  const rows = await adapter.select<{ count: number }>(`SELECT COUNT(*) as count FROM ${table}`);

  return rows[0].count;
}

async function column(table: string, column: string, key: any): Promise<any> {
  const rows = await adapter.select<Record<string, any>>(`SELECT ${column} FROM ${table} WHERE id = ?`, [key]);

  return rows[0]?.[column];
}

async function rowOf(table: string, key: any): Promise<Record<string, any> | undefined> {
  const rows = await adapter.select<Record<string, any>>(`SELECT * FROM ${table} WHERE id = ?`, [key]);

  return rows[0];
}

function statementCount(match: string): number {
  return statements.filter((query) => query.includes(match)).length;
}

function resetStatements(): void {
  statements = [];
}

describe.skipIf(!WITH_BETTER_SQLITE)('Ensemble write and lifecycle API (better-sqlite3)', () => {
  beforeEach(async () => {
    adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
    await adapter.connect();

    for (const statement of SCHEMA.split(';').filter((statement) => statement.trim() !== '')) {
      await adapter.query(statement);
    }

    manager = new DatabaseManager({
      default: 'main',
      connections: { main: { adapter: 'drizzle', driver: 'better-sqlite3', database: ':memory:' } },
    });
    manager.registerAdapter('drizzle', () => adapter);
    Ensemble.setConnectionResolver(manager);
    trackStatements();
  });

  afterEach(async () => {
    await adapter.disconnect();
    User.forgetObservers();
    Note.forgetObservers();
    Counter.forgetObservers();
    Team.forgetObservers();
    Member.forgetObservers();
  });

  // -------------------------------------------------------------------------
  // Create-or-update family
  // -------------------------------------------------------------------------

  it('firstOrCreate takes the row that exists and writes one that does not', async () => {
    const created = await User.firstOrCreate({ email: 'ada@example.com' }, { name: 'Ada' });
    const createdKey = created.getKey();

    const found = await User.firstOrCreate({ email: 'ada@example.com' }, { name: 'Someone else' });

    expect(found.getKey()).toBe(createdKey);
    expect(found.getAttribute('name')).toBe('Ada');
    expect(await count('users')).toBe(1);
  });

  it('firstOrCreate and createOrFirst agree when two writers race for the index', async () => {
    // Both searches run before either write lands, so exactly one insert is
    // refused by the unique index and its caller reads back the winner.
    const [first, second] = await Promise.all([
      User.firstOrCreate({ email: 'grace@example.com' }, { name: 'First' }),
      User.createOrFirst({ email: 'grace@example.com' }, { name: 'Second' }),
    ]);

    expect(first.getKey()).toBe(second.getKey());
    expect(await count('users')).toBe(1);
  });

  it('two createOrFirst calls on a free key end with one row and one winner', async () => {
    const [first, second] = await Promise.all([
      User.createOrFirst({ email: 'alan@example.com' }, { name: 'Alan' }),
      User.createOrFirst({ email: 'alan@example.com' }, { name: 'Turing' }),
    ]);

    expect(first.getKey()).toBe(second.getKey());
    expect(await count('users')).toBe(1);
  });

  it('createOrFirst hands a non-conflict failure up untouched', async () => {
    // A column the table does not have: not the index's doing, so nothing is
    // swallowed and no recovery read is attempted.
    await expect(Phantom.createOrFirst({ ghost: 1 })).rejects.toThrow(/no such column|has no column/i);
    expect(await count('teams')).toBe(0);
  });

  it('updateOrCreate writes the values onto the found row and seeds the new one', async () => {
    await User.create({ email: 'ada@example.com', name: 'Ada' });

    const updated = await User.updateOrCreate({ email: 'ada@example.com' }, { name: 'Augusta' });

    expect(updated.getAttribute('name')).toBe('Augusta');
    expect(await column('users', 'name', updated.getKey())).toBe('Augusta');

    const created = await User.updateOrCreate({ email: 'grace@example.com' }, { name: 'Grace' });

    expect(created.exists).toBe(true);
    expect(await count('users')).toBe(2);
  });

  it('updateOrCreate runs the full update lifecycle for the row it found', async () => {
    await User.create({ email: 'ada@example.com', name: 'Ada' });

    const events: string[] = [];
    User.observe({
      saving: () => void events.push('saving'),
      updating: () => void events.push('updating'),
      updated: () => void events.push('updated'),
      saved: () => void events.push('saved'),
      creating: () => void events.push('creating'),
      created: () => void events.push('created'),
    });

    await User.updateOrCreate({ email: 'ada@example.com' }, { name: 'Augusta' });

    // Once each, and the insert half stays silent for a row that already existed.
    expect(events).toEqual(['saving', 'updating', 'updated', 'saved']);
  });

  it('firstOrNew builds without writing and findOrNew keeps the key it looked for', async () => {
    const built = await User.firstOrNew({ email: 'ada@example.com' }, { name: 'Ada' });

    expect(built.exists).toBe(false);
    expect(await count('users')).toBe(0);

    const missing = await User.findOrNew(4242);

    expect(missing.exists).toBe(false);
    expect(missing.getKey()).toBe(4242);
  });

  it('incrementOrCreate seeds the default and counts the existing row', async () => {
    const created = await Counter.incrementOrCreate({ key: 'daily' }, 'count', 1, 1, { label: 'first' });

    expect(created.getAttribute('count')).toBe(1);
    expect(created.getAttribute('label')).toBe('first');
    expect(created.wasRecentlyCreated).toBe(true);

    const counted = await Counter.incrementOrCreate({ key: 'daily' }, 'count', 1, 5);

    expect(counted.getKey()).toBe(created.getKey());
    expect(counted.getAttribute('count')).toBe(6);
    expect(await column('counters', 'count', created.getKey())).toBe(6);
    // The row was counted, not recreated, and its label was nobody's to change.
    expect(await column('counters', 'label', created.getKey())).toBe('first');
    expect(await count('counters')).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Create/update entry points
  // -------------------------------------------------------------------------

  it('forceCreate writes a guarded column and create leaves it out', async () => {
    const created = await User.create({ email: 'ada@example.com', name: 'Ada', role: 'admin' });

    // The column kept its schema default: the guarded value never went near
    // the statement.
    expect(await column('users', 'role', created.getKey())).toBe('reader');

    const forced = await User.forceCreate({ email: 'grace@example.com', name: 'Grace', role: 'admin' });

    expect(await column('users', 'role', forced.getKey())).toBe('admin');
  });

  it('update writes the values through the save lifecycle', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada' });

    const events: string[] = [];
    User.observe({
      saving: () => void events.push('saving'),
      updating: () => void events.push('updating'),
      updated: () => void events.push('updated'),
      saved: () => void events.push('saved'),
    });

    expect(await user.update({ name: 'Augusta' })).toBe(true);
    expect(await column('users', 'name', user.getKey())).toBe('Augusta');
    expect(events).toEqual(['saving', 'updating', 'updated', 'saved']);
  });

  it('update answers false for a model that was never written', async () => {
    expect(await new User({ name: 'Ada' }).update({ name: 'Augusta' })).toBe(false);
    expect(await count('users')).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Quiet variants
  // -------------------------------------------------------------------------

  it('saveQuietly writes the row and fires no lifecycle events', async () => {
    const events: string[] = [];
    User.observe({
      saving: () => void events.push('saving'),
      creating: () => void events.push('creating'),
      created: () => void events.push('created'),
      saved: () => void events.push('saved'),
    });

    const user = new User({ email: 'ada@example.com', name: 'Ada' });

    expect(await user.saveQuietly()).toBe(true);
    expect(user.exists).toBe(true);
    expect(await count('users')).toBe(1);
    expect(events).toEqual([]);
  });

  it('createQuietly and forceCreateQuietly stay silent on the way in', async () => {
    const events: string[] = [];
    User.observe({
      creating: () => void events.push('creating'),
      created: () => void events.push('created'),
      saving: () => void events.push('saving'),
      saved: () => void events.push('saved'),
    });

    const quiet = await User.createQuietly({ email: 'ada@example.com', name: 'Ada' });
    const forced = await User.forceCreateQuietly({ email: 'grace@example.com', name: 'Grace', role: 'admin' });

    expect(quiet.exists).toBe(true);
    expect(await column('users', 'role', forced.getKey())).toBe('admin');
    expect(events).toEqual([]);
    expect(await count('users')).toBe(2);
  });

  it('quiet variants do not swallow database failures', async () => {
    await User.create({ email: 'ada@example.com', name: 'Ada' });

    const dupe = new User({ email: 'ada@example.com', name: 'Duplicate' });

    await expect(dupe.saveQuietly()).rejects.toThrow(/UNIQUE/i);
    expect(dupe.exists).toBe(false);
    expect(await count('users')).toBe(1);

    const events: string[] = [];
    User.observe({ saving: () => void events.push('saving') });

    await expect(new User({ email: 'grace@example.com' }).saveQuietly()).resolves.toBe(true);
    expect(events).toEqual([]);
  });

  it('updateQuietly and deleteQuietly move the row without a word', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada' });
    const events: string[] = [];
    User.observe({
      updating: () => void events.push('updating'),
      updated: () => void events.push('updated'),
      deleting: () => void events.push('deleting'),
      deleted: () => void events.push('deleted'),
      saving: () => void events.push('saving'),
      saved: () => void events.push('saved'),
    });

    expect(await user.updateQuietly({ name: 'Augusta' })).toBe(true);
    expect(await column('users', 'name', user.getKey())).toBe('Augusta');

    expect(await user.deleteQuietly()).toBe(true);
    expect(await count('users')).toBe(0);
    expect(events).toEqual([]);
  });

  it('deleteQuietly trashes a soft-deleting model instead of removing it', async () => {
    const note = await Note.create({ body: 'keeper' });
    const events: string[] = [];
    Note.observe({ deleting: () => void events.push('deleting'), deleted: () => void events.push('deleted') });

    expect(await note.deleteQuietly()).toBe(true);

    expect((await rowOf('notes', note.getKey()))?.deleted_at).not.toBeNull();
    expect(await count('notes')).toBe(1);
    expect(events).toEqual([]);
  });

  it('replicateQuietly hands back an unsaved copy in silence', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada', votes: 3 });
    const events: string[] = [];
    User.observe({ creating: () => void events.push('creating'), saved: () => void events.push('saved') });

    const copy = await user.replicateQuietly(['email']);

    expect(copy.exists).toBe(false);
    expect(copy.getAttribute('votes')).toBe(3);
    expect(events).toEqual([]);

    await copy.save();

    expect(await count('users')).toBe(2);
  });

  it('pushQuietly saves the model and its loaded relations without events anywhere', async () => {
    const team = await Team.create({ name: 'Platform' });
    const member = new Member({ team_id: team.getKey(), name: 'Ada' });
    team.setRelation('members', [member]);

    const events: string[] = [];
    Team.observe({ saving: () => void events.push('team'), created: () => void events.push('team') });
    Member.observe({ saving: () => void events.push('member'), created: () => void events.push('member') });

    expect(await team.pushQuietly()).toBe(true);

    expect(member.exists).toBe(true);
    expect(await count('members')).toBe(1);
    expect(events).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // saveOrIgnore
  // -------------------------------------------------------------------------

  it('saveOrIgnore inserts a free row and absorbs the conflict of a taken one', async () => {
    const events: string[] = [];
    User.observe({
      creating: () => void events.push('creating'),
      created: () => void events.push('created'),
      saved: () => void events.push('saved'),
    });

    const saved = new User({ email: 'ada@example.com', name: 'Ada' });

    expect(await saved.saveOrIgnore()).toBe(true);
    expect(saved.exists).toBe(true);
    expect(saved.getKey()).toBeDefined();

    const dupe = new User({ email: 'ada@example.com', name: 'Duplicate' });

    expect(await dupe.saveOrIgnore()).toBe(false);
    expect(dupe.exists).toBe(false);
    expect(await count('users')).toBe(1);

    // The refused row never completed its lifecycle: no created, no saved.
    expect(events).toEqual(['creating', 'created', 'saved', 'creating']);
  });

  it('saveOrIgnore narrows the ignore to the named unique columns', async () => {
    await User.create({ email: 'ada@example.com', name: 'Ada' });

    const ignored = new User({ email: 'ada@example.com', name: 'Duplicate' });

    expect(await ignored.saveOrIgnore({}, ['email'])).toBe(false);
    expect(await count('users')).toBe(1);
  });

  it('saveOrIgnore keeps other failures loud', async () => {
    await expect(new User({ email: 'ada@example.com' }).saveOrIgnore({}, ['nonexistent'])).rejects.toThrow();
  });

  it('saveOrIgnore refuses a model that already exists', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada' });

    await expect(user.saveOrIgnore()).rejects.toThrow('Cannot use saveOrIgnore on an existing model');
  });

  it('saveOrIgnore runs the creation hooks and can be halted', async () => {
    User.observe({ creating: () => false });

    expect(await new User({ email: 'ada@example.com' }).saveOrIgnore()).toBe(false);
    expect(await count('users')).toBe(0);

    Note.forgetObservers();
    User.forgetObservers();

    User.observe({ saving: () => false });

    expect(await new User({ email: 'ada@example.com' }).saveOrIgnore()).toBe(false);
    expect(await count('users')).toBe(0);
  });

  // -------------------------------------------------------------------------
  // or-fail variants
  // -------------------------------------------------------------------------

  it('deleteOrFail writes inside a transaction and refuses a cancelled delete loudly', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada' });

    expect(await user.deleteOrFail()).toBe(true);
    expect(await count('users')).toBe(0);

    const note = await Note.create({ body: 'keeper' });
    Note.observe({ deleting: () => false });

    await expect(note.deleteOrFail()).rejects.toThrow('cancelled by a model event');
    expect((await rowOf('notes', note.getKey()))?.deleted_at).toBeNull();

    expect(await new Note({ body: 'unsaved' }).deleteOrFail()).toBe(false);
  });

  it('updateOrFail writes inside a transaction and refuses a cancelled update loudly', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada' });

    expect(await user.updateOrFail({ name: 'Augusta' })).toBe(true);
    expect(await column('users', 'name', user.getKey())).toBe('Augusta');

    User.observe({ updating: () => false });
    user.setAttribute('name', 'Nobody');

    await expect(user.updateOrFail()).rejects.toThrow('cancelled by a model event');
    expect(await column('users', 'name', user.getKey())).toBe('Augusta');

    expect(await new User({ name: 'Ada' }).updateOrFail({ name: 'x' })).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Bulk writes
  // -------------------------------------------------------------------------

  it('upsert inserts the free rows and updates the ones the index holds', async () => {
    const ada = await User.create({ email: 'ada@example.com', name: 'Ada', votes: 1 });
    await adapter.query('UPDATE users SET created_at = ?, updated_at = ? WHERE id = ?', [
      '2020-01-01 00:00:00',
      '2020-01-01 00:00:00',
      ada.getKey(),
    ]);

    const affected = await User.upsert(
      [
        { email: 'ada@example.com', name: 'Augusta', votes: 4 },
        { email: 'grace@example.com', name: 'Grace', votes: 2 },
      ],
      'email'
    );

    // One row refreshed, one written: the affected count covers both.
    expect(affected).toBe(2);
    expect(await count('users')).toBe(2);
    expect(await column('users', 'name', ada.getKey())).toBe('Augusta');
    expect(await column('users', 'votes', ada.getKey())).toBe(4);

    // Timestamps: the refresh moves the clock and leaves the row's beginning
    // exactly where it was - created_at was never in the update list.
    expect(await column('users', 'created_at', ada.getKey())).toBe('2020-01-01 00:00:00');
    expect(new Date(await column('users', 'updated_at', ada.getKey())).getTime()).toBeGreaterThan(
      Date.parse('2020-01-01 00:00:00')
    );
  });

  it('upsert answers zero for no rows and takes an explicit update list', async () => {
    expect(await User.upsert([], 'email')).toBe(0);

    const ada = await User.create({ email: 'ada@example.com', name: 'Ada', votes: 1 });

    // Only `votes` refreshes on conflict; `name` stays untouched below.
    await User.query().upsert({ email: 'ada@example.com', name: 'Renamed', votes: 7 }, 'email', ['votes']);

    expect(await column('users', 'name', ada.getKey())).toBe('Ada');
    expect(await column('users', 'votes', ada.getKey())).toBe(7);
  });

  it('upsert binds a value given in map form instead of the incoming one', async () => {
    const ada = await User.create({ email: 'ada@example.com', name: 'Ada', votes: 1 });

    await User.upsert({ email: 'ada@example.com', name: 'Fresh', votes: 9 }, 'email', { votes: 3 });

    // The insert carried 9, the conflict rule says 3: the bound value wins.
    expect(await column('users', 'votes', ada.getKey())).toBe(3);
    // The map form names the whole update list: name was nobody's to refresh.
    expect(await column('users', 'name', ada.getKey())).toBe('Ada');
  });

  it('upsert demands a unique column to conflict against', async () => {
    await expect(User.upsert({ email: 'ada@example.com' }, [])).rejects.toThrow('unique columns must not be empty');
  });

  it('builder increments and decrements several columns in one statement', async () => {
    const ada = await User.create({ email: 'ada@example.com', name: 'Ada', votes: 1, views: 10 });

    resetStatements();

    const affected = await User.query().where('id', '=', ada.getKey()).incrementEach({ votes: 2, views: 5 });

    expect(affected).toBe(1);
    expect(statementCount('UPDATE "users"')).toBe(1);

    const stored = await rowOf('users', ada.getKey());

    expect(stored?.votes).toBe(3);
    expect(stored?.views).toBe(15);
    expect(stored?.updated_at).not.toBeNull();
  });

  it('builder decrements the same set back down, scopes included', async () => {
    await User.create({ email: 'ada@example.com', name: 'Ada', votes: 6, views: 20 });
    await User.create({ email: 'grace@example.com', name: 'Grace', votes: 6, views: 20 });

    resetStatements();

    const affected = await User.query().where('name', '=', 'Ada').decrementEach({ votes: 1, views: 5 });

    expect(affected).toBe(1);
    expect(statementCount('UPDATE "users"')).toBe(1);

    expect(await column('users', 'votes', (await User.firstWhere('name', 'Grace'))?.getKey())).toBe(6);
  });

  it('model incrementEach moves every column atomically and reflects it in memory', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada', votes: 1, views: 10 });

    resetStatements();

    // A concurrent writer moved votes after the model was read: the database's
    // arithmetic composes with it, the model mirrors the amount it asked for.
    await adapter.query('UPDATE users SET votes = votes + 10 WHERE id = ?', [user.getKey()]);

    await user.incrementEach({ votes: 2, views: 5 });

    expect(statementCount('UPDATE "users"')).toBe(1);
    expect(await column('users', 'votes', user.getKey())).toBe(13);
    expect(user.getAttribute('votes')).toBe(3);
    expect(await column('users', 'views', user.getKey())).toBe(15);
    expect(user.getAttribute('views')).toBe(15);
    expect(user.isDirty()).toBe(false);
    expect(user.wasChanged(['votes', 'views'])).toBe(true);
  });

  it('model decrementEach moves the other way and stamps the clock', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada', votes: 5, views: 20 });

    await user.decrementEach({ votes: 2, views: 5 });

    expect(await column('users', 'votes', user.getKey())).toBe(3);
    expect(await column('users', 'views', user.getKey())).toBe(15);
    expect(user.getAttribute('votes')).toBe(3);
    expect(await column('users', 'updated_at', user.getKey())).not.toBeNull();
  });

  it('incrementEach fires the update half of the lifecycle once', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada' });

    const events: string[] = [];
    User.observe({
      updating: () => void events.push('updating'),
      updated: () => void events.push('updated'),
      saving: () => void events.push('saving'),
      saved: () => void events.push('saved'),
    });

    await user.incrementEach({ votes: 1 });

    expect(events).toEqual(['updating', 'updated']);
  });

  it('incrementEach rejects a non-numeric amount and a nameless column list', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada' });

    await expect(user.incrementEach({ votes: 'two' as any })).rejects.toThrow('Non-numeric value');
    await expect(user.incrementEach(['votes'] as any)).rejects.toThrow('Non-associative array');
  });

  it('updateOrInsert writes the row the attributes describe, then refreshes it', async () => {
    resetStatements();

    expect(await User.query().updateOrInsert({ email: 'ada@example.com' }, { name: 'Ada' })).toBe(true);

    const ada = await User.firstWhere('email', 'ada@example.com');

    expect(ada?.getAttribute('name')).toBe('Ada');
    expect(await count('users')).toBe(1);

    expect(await User.query().updateOrInsert({ email: 'ada@example.com' }, { name: 'Augusta' })).toBe(true);

    expect(await column('users', 'name', ada?.getKey())).toBe('Augusta');
    expect(await count('users')).toBe(1);
  });

  it('updateOrInsert with nothing to write still answers for the row it found', async () => {
    await User.create({ email: 'ada@example.com', name: 'Ada' });

    expect(await User.query().updateOrInsert({ email: 'ada@example.com' })).toBe(true);

    const created = await User.query().updateOrInsert({ email: 'grace@example.com', name: 'Grace' });

    expect(created).toBe(true);
    expect(await User.firstWhere('email', 'grace@example.com')).toBeTruthy();
  });

  // -------------------------------------------------------------------------
  // Events fire exactly once
  // -------------------------------------------------------------------------

  it('a create, an update, and a delete each run their lifecycle once', async () => {
    const events: string[] = [];

    User.observe({
      creating: () => void events.push('creating'),
      created: () => void events.push('created'),
      updating: () => void events.push('updating'),
      updated: () => void events.push('updated'),
      saving: () => void events.push('saving'),
      saved: () => void events.push('saved'),
      deleting: () => void events.push('deleting'),
      deleted: () => void events.push('deleted'),
    });

    const user = await User.create({ email: 'ada@example.com', name: 'Ada' });
    await user.update({ name: 'Augusta' });
    await user.delete();

    expect(events).toEqual([
      'saving',
      'creating',
      'created',
      'saved',
      'saving',
      'updating',
      'updated',
      'saved',
      'deleting',
      'deleted',
    ]);
  });

  // -------------------------------------------------------------------------
  // Touch suppression
  // -------------------------------------------------------------------------

  it('a chaperone stamps its owner unless touching is switched off', async () => {
    const team = await Team.create({ name: 'Platform' });
    await adapter.query('UPDATE teams SET updated_at = ? WHERE id = ?', ['2020-01-01 00:00:00', team.getKey()]);

    const member = await Member.create({ team_id: team.getKey(), name: 'Ada' });
    await member.team(); // resolve once to register the chaperone

    // Baseline: saving the child moves the owner's clock.
    await member.update({ name: 'Augusta' });
    expect(await column('teams', 'updated_at', team.getKey())).not.toBe('2020-01-01 00:00:00');

    await adapter.query('UPDATE teams SET updated_at = ? WHERE id = ?', ['2020-01-01 00:00:00', team.getKey()]);

    expect(Team.isIgnoringTouch()).toBe(false);

    await Team.withoutTouching(async () => {
      expect(Team.isIgnoringTouch()).toBe(true);

      await member.update({ name: 'Someone else' });
    });

    // The owner stayed put for the length of the window...
    expect(await column('teams', 'updated_at', team.getKey())).toBe('2020-01-01 00:00:00');
    // ...and is touchable again the moment it closes.
    expect(Team.isIgnoringTouch()).toBe(false);

    await member.update({ name: 'Final' });
    expect(await column('teams', 'updated_at', team.getKey())).not.toBe('2020-01-01 00:00:00');
  });

  it('withoutTouchingOn suppresses the classes it names', async () => {
    const team = await Team.create({ name: 'Platform' });
    const member = await Member.create({ team_id: team.getKey(), name: 'Ada' });
    await member.team();

    await adapter.query('UPDATE teams SET updated_at = ? WHERE id = ?', ['2020-01-01 00:00:00', team.getKey()]);

    await Team.withoutTouchingOn([Team], async () => {
      await member.update({ name: 'Augusta' });
    });

    expect(await column('teams', 'updated_at', team.getKey())).toBe('2020-01-01 00:00:00');
  });

  it('a model with no clock is always ignoring touch', async () => {
    class Silent extends Ensemble {
      protected timestamps: boolean = false;

      getTable(): string {
        return 'teams';
      }
    }

    expect(Silent.isIgnoringTouch()).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Transactions and savepoints
  // -------------------------------------------------------------------------

  it('withSavepointIfNeeded runs straight through outside a transaction', async () => {
    const connection = manager.connection();
    const level = connection.getTransactionLevel();

    const result = await User.query().withSavepointIfNeeded(async () => {
      await User.create({ email: 'ada@example.com', name: 'Ada' });
      return 'done';
    });

    expect(result).toBe('done');
    expect(connection.getTransactionLevel()).toBe(level);
    expect(await count('users')).toBe(1);
  });

  it('an inner savepoint unwinds only its own writes', async () => {
    const connection = manager.connection();

    await connection.transaction(async () => {
      await User.create({ email: 'ada@example.com', name: 'Outer' });

      await expect(
        User.query().withSavepointIfNeeded(async () => {
          await User.create({ email: 'grace@example.com', name: 'Inner' });
          throw new Error('inner refused');
        })
      ).rejects.toThrow('inner refused');
    });

    const rows = await adapter.select<{ name: string }>('SELECT name FROM users');

    expect(rows.map((row) => row.name)).toEqual(['Outer']);
  });

  it('createOrFirst survives its conflict inside an open transaction', async () => {
    const written = await User.create({ email: 'ada@example.com', name: 'Ada' });
    const connection = manager.connection();

    const winner = await connection.transaction(async () => {
      const raced = await User.createOrFirst({ email: 'ada@example.com' }, { name: 'Duplicate' });

      // The refused insert rolled back to its savepoint; the transaction lives on.
      await User.create({ email: 'grace@example.com', name: 'Grace' });

      return raced;
    });

    expect(winner.getKey()).toBe(written.getKey());
    expect(await count('users')).toBe(2);
  });

  it('saveOrFail inside a transaction nests through a savepoint', async () => {
    const connection = manager.connection();
    await User.create({ email: 'ada@example.com', name: 'Ada' });
    const user = await User.firstWhere('email', 'ada@example.com');

    User.observe({ updating: () => false });

    await connection.transaction(async () => {
      await User.create({ email: 'grace@example.com', name: 'Grace' });

      await expect(user!.updateOrFail({ name: 'Augusta' })).rejects.toThrow('cancelled by a model event');
    });

    // The refused update unwound to its savepoint and the outer write stayed.
    expect(await column('users', 'name', user!.getKey())).toBe('Ada');
    expect(await User.firstWhere('email', 'grace@example.com')).toBeTruthy();
  });

  it('refreshForUpdate reads the row back through a locked write read', async () => {
    const user = await User.create({ email: 'ada@example.com', name: 'Ada' });

    await adapter.query('UPDATE users SET name = ? WHERE id = ?', ['Changed', user.getKey()]);

    await manager.connection().transaction(async () => {
      await user.refreshForUpdate();
    });

    expect(user.getAttribute('name')).toBe('Changed');
  });

  it('onWriteConnection reads the freshest committed row', async () => {
    await User.create({ email: 'ada@example.com', name: 'Ada' });

    const users = await User.onWriteConnection().get();

    expect(users).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // Force destroy / model keys and connections
  // -------------------------------------------------------------------------

  it('forceDestroy removes even the trashed rows of a soft-deleting model', async () => {
    const note = await Note.create({ body: 'keeper' });
    await note.delete(); // trashed, still in the table

    expect(await count('notes')).toBe(1);

    expect(await Note.forceDestroy(note.getKey())).toBe(1);

    expect(await count('notes')).toBe(0);
  });

  it('key, table, and connection accessors steer the model', async () => {
    const user = new User({ name: 'Ada' });

    expect(user.getKeyName()).toBe('id');
    expect(user.getQualifiedKeyName()).toBe('users.id');
    expect(user.getConnectionName()).toBeUndefined();

    user.setKeyName('email');
    user.setAttribute('email', 'ada@example.com');
    expect(user.getKey()).toBe('ada@example.com');

    const redirected = new Loose();
    redirected.setTable('notes');
    redirected.forceFill({ body: 'redirected' });
    await redirected.save();

    expect(await column('notes', 'body', redirected.getKey())).toBe('redirected');

    const named = new User({ name: 'Ada' }).setConnection('main');
    expect(named.getConnectionName()).toBe('main');
    expect(named.getConnection()).toBe(manager.connection('main'));
  });

  it('forceFill writes guarded columns without an unguard window', async () => {
    const user = new User({ name: 'Ada' });

    expect(user.fill({ role: 'admin' }).getAttribute('role')).toBeUndefined();
    expect(user.forceFill({ role: 'admin' }).getAttribute('role')).toBe('admin');
  });

  it('setIncrementing lets the caller name the row', async () => {
    const ticket = new Ticket({ id: 'T-1', label: 'broken build' });
    ticket.setIncrementing(false);

    expect(ticket.getIncrementing()).toBe(false);

    await ticket.save();

    expect(await count('tickets')).toBe(1);
    expect(ticket.getKey()).toBe('T-1');
  });

  it('setPerPage decides the page size of the model queries', async () => {
    await User.create({ email: 'ada@example.com', name: 'Ada' });
    await User.create({ email: 'grace@example.com', name: 'Grace' });

    const user = new User();
    expect(user.getPerPage()).toBe(15);
    expect(user.setPerPage(4).getPerPage()).toBe(4);

    const query = User.query();
    query.getModel().setPerPage(1);

    resetStatements();
    const page = await query.paginate();

    expect(page.data).toHaveLength(1);
    // One page statement, sized by the model: the count query is not a page.
    expect(
      statements.filter((query) => query.startsWith('SELECT * FROM "users"') && query.includes('LIMIT 1'))
    ).toHaveLength(1);
  });

  it('withAttributes seeds the created row and constrains the query', async () => {
    const team = await Team.create({ name: 'Platform' });

    const member = await Member.query().withAttributes({ team_id: team.getKey() }).create({ name: 'Ada' });

    expect(member.getAttribute('team_id')).toBe(team.getKey());

    const listed = await Member.query().withAttributes('name', 'Ada').get();

    expect(listed).toHaveLength(1);
    expect(listed[0].getKey()).toBe(member.getKey());
  });
});
