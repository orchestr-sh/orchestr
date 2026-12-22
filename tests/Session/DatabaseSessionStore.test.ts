/**
 * DatabaseSessionStore against a real SQLite database
 *
 * What this suite proves is the persistence half of the session contract: a row
 * written by one store instance is read back by a fresh one, an expired row
 * reads as missing until the lottery or `gc()` prunes it, regeneration and
 * destruction take the old row with them, concurrent saves settle on a single
 * row, and the session middleware drives the whole cycle over HTTP. The table is
 * created from `defineSessionsTable` - the definition `session:table` writes out -
 * so the fixture cannot drift from the schema the driver expects.
 *
 * Runs only when the better-sqlite3 driver is installed.
 */

import { WITH_BETTER_SQLITE } from '@tests/Database/support';
import { cookieValue, handle } from '@tests/Session/support';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSessionStoreConfig } from '@/Session/Stores/DatabaseSessionStore';
import type { SessionTableQuery } from '@/Session/Stores/DatabaseSessionStore';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { Connection } from '@/Database/Connection';
import { SchemaBuilder } from '@/Database/Migrations/SchemaBuilder';
import { Application } from '@/Foundation/Application';
import { Kernel } from '@/Foundation/Http/Kernel';
import { Router } from '@/Routing/Router';
import { makeStartSession } from '@/Session/Middleware/StartSession';
import { SessionManager } from '@/Session/SessionManager';
import { SessionServiceProvider } from '@/Session/SessionServiceProvider';
import { defineSessionsTable } from '@/Session/SessionTable';
import { DatabaseSessionStore } from '@/Session/Stores/DatabaseSessionStore';
import { TestClient } from '@/Testing/TestClient';

const LIFETIME = 120;

/**
 * The store defaults the suite runs on. The lottery is switched off so a write
 * never prunes a row a later assertion still needs; the lottery has its own
 * tests, and the middleware suite turns it off for the same reason.
 */
const BASE_CONFIG: DatabaseSessionStoreConfig = { driver: 'database', lifetime: LIFETIME, lottery: [0, 100] };

/**
 * A table seam whose every statement fails, standing in for a database the
 * session cannot reach.
 */
class UnreachableTable implements SessionTableQuery {
  readonly statements: string[] = [];

  where(): this {
    return this;
  }

  async first(): Promise<Record<string, any> | null> {
    this.statements.push('select');

    throw new Error('database is locked');
  }

  async insert(): Promise<unknown> {
    this.statements.push('insert');

    throw new Error('database is locked');
  }

  async update(): Promise<number> {
    this.statements.push('update');

    throw new Error('database is locked');
  }

  async delete(): Promise<number> {
    this.statements.push('delete');

    throw new Error('database is locked');
  }
}

/**
 * A table seam that behaves like a lost insert race: the update finds no row,
 * the insert hits the primary key, and the retry finds the row the other
 * request created.
 */
class ConflictingInsertTable implements SessionTableQuery {
  readonly statements: string[] = [];

  where(): this {
    return this;
  }

  async first(): Promise<Record<string, any> | null> {
    return null;
  }

  async insert(): Promise<unknown> {
    this.statements.push('insert');

    throw new Error('UNIQUE constraint failed: sessions.id');
  }

  async update(): Promise<number> {
    this.statements.push('update');

    return this.statements.filter((statement) => statement === 'update').length > 1 ? 1 : 0;
  }

  async delete(): Promise<number> {
    this.statements.push('delete');

    return 0;
  }
}

/**
 * A stand-in for the application encrypter: reversible, key-dependent and
 * string-to-string, which is the whole contract the store's seal uses.
 */
function fakeEncrypter(key: string): { encryptString(value: string): string; decryptString(payload: string): string } {
  return {
    encryptString: (value) => `${key}:${Buffer.from(value, 'utf-8').toString('base64')}`,
    decryptString: (payload) => {
      const [prefix, encoded] = payload.split(':');

      if (prefix !== key || !encoded) {
        throw new Error('The payload is invalid.');
      }

      return Buffer.from(encoded, 'base64').toString('utf-8');
    },
  };
}

describe.skipIf(!WITH_BETTER_SQLITE)('DatabaseSessionStore (better-sqlite3)', () => {
  let adapter: DrizzleAdapter;
  let connection: Connection;

  beforeEach(async () => {
    adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
    await adapter.connect();

    connection = new Connection(adapter, { driver: 'better-sqlite3', database: ':memory:' });
    await new SchemaBuilder(connection).create('sessions', defineSessionsTable);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await adapter.disconnect();
  });

  /** A store on the shared connection, with the table seam wired in */
  function makeStore(overrides: Partial<DatabaseSessionStoreConfig> = {}, id?: string): DatabaseSessionStore {
    return new DatabaseSessionStore(
      { ...BASE_CONFIG, resolveTable: () => connection.table('sessions'), ...overrides },
      id
    );
  }

  /** Every stored session, most recently written first */
  async function stored(): Promise<Array<Record<string, any>>> {
    return await connection.table('sessions').orderBy('last_activity', 'desc').get();
  }

  /** Write one session and hand back its ID */
  async function seed(key: string, value: any): Promise<string> {
    const writer = makeStore();
    await writer.start();
    writer.put(key, value);
    writer.save();
    await writer.whenSaved();

    return writer.getId();
  }

  /** Age a stored row past the lifetime, the way an idle session ages */
  async function age(id: string, seconds: number): Promise<void> {
    await connection.query('update "sessions" set "last_activity" = ? where "id" = ?', [
      Math.floor(Date.now() / 1000) - seconds,
      id,
    ]);
  }

  describe('persistence', () => {
    it('resumes a session another store instance wrote from the same cookie ID', async () => {
      const first = makeStore();
      await first.start();
      first.put('greeting', 'hello');
      first.put('user.name', 'ada');
      first.save();
      await first.whenSaved();

      const resumed = makeStore({}, first.getId());
      await resumed.start();

      expect(resumed.getId()).toBe(first.getId());
      expect(resumed.get('greeting')).toBe('hello');
      expect(resumed.get('user.name')).toBe('ada');
      expect(await stored()).toHaveLength(1);
    });

    it('stores the encoded payload with its activity stamp and origin columns', async () => {
      const writer = makeStore();
      writer.setRequest({
        ip: () => '203.0.113.7',
        header: (name) => (name === 'User-Agent' ? 'Orchestr Tests' : undefined),
      });
      await writer.start();
      writer.put('greeting', 'hello');
      writer.save();
      await writer.whenSaved();

      const [row] = await stored();

      expect(row.id).toBe(writer.getId());
      expect(row.ip_address).toBe('203.0.113.7');
      expect(row.user_agent).toBe('Orchestr Tests');
      expect(row.user_id).toBeNull();
      expect(Number(row.last_activity)).toBeGreaterThan(0);
      expect(JSON.parse(Buffer.from(row.payload, 'base64').toString('utf-8'))).toMatchObject({ greeting: 'hello' });
    });

    it('records the authenticated user through the guard seam', async () => {
      const writer = makeStore({ userId: () => 42 });
      await writer.start();
      writer.save();
      await writer.whenSaved();

      expect((await stored())[0].user_id).toBe(42);
    });

    it('shortens an oversized user agent instead of failing the write', async () => {
      const writer = makeStore();
      writer.setRequest({ ip: () => null, header: () => 'x'.repeat(900) });
      await writer.start();
      writer.save();
      await writer.whenSaved();

      expect((await stored())[0].user_agent).toHaveLength(500);
    });

    it('keeps sessions apart by ID', async () => {
      const one = makeStore();
      const two = makeStore();
      await one.start();
      await two.start();

      one.put('owner', 'one');
      one.save();
      two.save();
      await Promise.all([one.whenSaved(), two.whenSaved()]);

      const oneAgain = makeStore({}, one.getId());
      const twoAgain = makeStore({}, two.getId());
      await oneAgain.start();
      await twoAgain.start();

      expect(oneAgain.get('owner')).toBe('one');
      expect(twoAgain.get('owner')).toBeUndefined();
      expect(await stored()).toHaveLength(2);
    });

    it('starts an empty session for an ID that was never stored', async () => {
      const fresh = makeStore({}, 'a'.repeat(40));
      await fresh.start();

      expect(fresh.get('anything')).toBeUndefined();
      expect(fresh.token()).toMatch(/^[a-zA-Z0-9]{40}$/);
      expect(await stored()).toHaveLength(0);
    });

    it('treats a corrupt payload as a missing session', async () => {
      const id = 'c'.repeat(40);
      await connection
        .table('sessions')
        .insert({ id, payload: 'not-even-encodable-json', last_activity: Math.floor(Date.now() / 1000) });

      const reader = makeStore({}, id);
      await reader.start();

      expect(reader.get('anything')).toBeUndefined();
    });

    it('refuses to hand out a session it cannot read and says why', async () => {
      const table = new UnreachableTable();

      await expect(makeStore({ resolveTable: () => table }).start()).rejects.toThrow(/locked/);
      expect(table.statements).toEqual(['select']);
    });

    it('explains a missing connection instead of failing on an opaque error', async () => {
      const orphan = new DatabaseSessionStore({ driver: 'database' }, 'f'.repeat(40));

      await expect(orphan.start()).rejects.toThrow(/\[database\] session driver needs a connection/);
    });
  });

  describe('expiry', () => {
    it('reads an expired session as missing and leaves the row for the collector', async () => {
      const id = await seed('greeting', 'hello');
      await age(id, (LIFETIME + 1) * 60);

      const stale = makeStore({}, id);
      await stale.start();

      expect(stale.get('greeting')).toBeUndefined();
      expect((await stored())[0].id).toBe(id);
    });

    it('prunes rows past the lifetime through gc() and reports how many went', async () => {
      const stale = await seed('greeting', 'old');
      await age(stale, (LIFETIME + 1) * 60);
      await seed('greeting', 'fresh');

      const removed = await makeStore().gc();

      expect(removed).toBe(1);

      const survivors = await stored();
      expect(survivors).toHaveLength(1);
      expect(survivors[0].id).not.toBe(stale);
    });

    it('prunes on the configured lottery and never when the lottery is off', async () => {
      const stale = await seed('greeting', 'old');
      await age(stale, (LIFETIME + 1) * 60);

      // Every hit prunes: Laravel's lottery at [1, 1]
      const writing = makeStore({ lottery: [1, 1] });
      await writing.start();
      writing.put('greeting', 'new');
      writing.save();
      await writing.whenSaved();

      expect((await stored()).map((row) => row.id)).toEqual([writing.getId()]);

      const aged = await seed('greeting', 'old again');
      await age(aged, (LIFETIME + 1) * 60);

      // A zero-hit lottery never prunes
      const idle = makeStore({ lottery: [0, 100] });
      await idle.start();
      idle.put('greeting', 'kept');
      idle.save();
      await idle.whenSaved();

      expect((await stored()).map((row) => row.id).sort()).toEqual([writing.getId(), aged, idle.getId()].sort());
    });

    it("prunes on Laravel's [2, 100] odds when no lottery is configured", async () => {
      const stale = await seed('greeting', 'old');
      await age(stale, (LIFETIME + 1) * 60);

      // A draw of 0 lands inside the default two-in-a-hundred chance
      const random = vi.spyOn(Math, 'random').mockReturnValue(0);

      const writer = makeStore({ lottery: undefined });
      await writer.start();
      writer.put('greeting', 'new');
      writer.save();
      await writer.whenSaved();

      random.mockRestore();

      expect((await stored()).map((row) => row.id)).toEqual([writer.getId()]);
    });

    it('refreshes the activity stamp so an active session keeps living', async () => {
      vi.useFakeTimers({ now: new Date() });

      const id = await seed('greeting', 'hello');

      vi.setSystemTime(new Date(Date.now() + 119 * 60 * 1000));

      const resumed = makeStore({}, id);
      await resumed.start();
      expect(resumed.get('greeting')).toBe('hello');
      resumed.save();
      await resumed.whenSaved();

      vi.setSystemTime(new Date(Date.now() + 3 * 60 * 1000));

      const later = makeStore({}, id);
      await later.start();

      expect(later.get('greeting')).toBe('hello');
    });
  });

  describe('lifecycle', () => {
    it('regenerate() moves the session to a new row and discards the old one', async () => {
      const first = makeStore();
      await first.start();
      first.put('greeting', 'hello');
      first.save();
      await first.whenSaved();

      const before = first.getId();
      first.regenerate();
      first.save();
      await first.whenSaved();

      expect(first.getId()).not.toBe(before);
      expect(first.get('greeting')).toBe('hello');
      expect(await connection.table('sessions').where('id', before).first()).toBeNull();

      const stored_ = await stored();
      expect(stored_).toHaveLength(1);
      expect(stored_[0].id).toBe(first.getId());
    });

    it('invalidate() clears the data and removes the row it was stored under', async () => {
      const first = makeStore();
      await first.start();
      first.put('greeting', 'hello');
      first.save();
      await first.whenSaved();

      const before = first.getId();
      first.invalidate();
      first.save();
      await first.whenSaved();

      expect(first.getId()).not.toBe(before);
      expect(first.get('greeting')).toBeUndefined();
      expect(await connection.table('sessions').where('id', before).first()).toBeNull();
    });

    it('ages flash data for exactly one subsequent request', async () => {
      const first = makeStore();
      await first.start();
      first.flash('status', 'Created');
      first.save();
      await first.whenSaved();

      const second = makeStore({}, first.getId());
      await second.start();
      expect(second.get('status')).toBe('Created');
      second.save();
      await second.whenSaved();

      const third = makeStore({}, second.getId());
      await third.start();

      expect(third.get('status')).toBeUndefined();
    });

    it('keep() preserves only the named flash keys', async () => {
      const first = makeStore();
      await first.start();
      first.flash('kept', 'yes');
      first.flash('dropped', 'no');
      first.save();
      await first.whenSaved();

      const second = makeStore({}, first.getId());
      await second.start();
      second.keep('kept');
      second.save();
      await second.whenSaved();

      const third = makeStore({}, second.getId());
      await third.start();

      expect(third.get('kept')).toBe('yes');
      expect(third.get('dropped')).toBeUndefined();
    });

    it('keeps the CSRF token across instances and replaces it on demand', async () => {
      const first = makeStore();
      await first.start();
      const token = first.token();
      first.save();
      await first.whenSaved();

      const second = makeStore({}, first.getId());
      await second.start();
      expect(second.token()).toBe(token);

      const fresh = second.regenerateToken();
      second.save();
      await second.whenSaved();

      const third = makeStore({}, second.getId());
      await third.start();

      expect(third.token()).toBe(fresh);
    });
  });

  describe('concurrent requests', () => {
    it('settles concurrent saves of a brand-new session on one row', async () => {
      const id = 'd'.repeat(40);

      // Six requests for the same fresh ID: none of them sees a row at start(),
      // so they all race to create it
      const racing = Array.from({ length: 6 }, () => makeStore({}, id));
      await Promise.all(racing.map((store) => store.start()));

      racing.forEach((store, index) => {
        store.put('base', 'kept');
        store.put('writer', index);
      });
      racing.forEach((store) => store.save());
      await Promise.all(racing.map((store) => store.whenSaved()));

      const rows = await stored();
      expect(rows).toHaveLength(1);

      const payload = JSON.parse(Buffer.from(rows[0].payload, 'base64').toString('utf-8'));
      expect(payload.base).toBe('kept');
      expect([0, 1, 2, 3, 4, 5]).toContain(payload.writer);

      const reader = makeStore({}, id);
      await reader.start();

      expect(reader.get('base')).toBe('kept');
      expect(reader.get('writer')).toBe(payload.writer);
    });

    it('interleaves saves to an existing row without corrupting or duplicating it', async () => {
      const id = 'e'.repeat(40);

      const seeded = makeStore({}, id);
      await seeded.start();
      seeded.put('base', 'kept');
      seeded.save();
      await seeded.whenSaved();

      const racing = Array.from({ length: 5 }, () => makeStore({}, id));
      await Promise.all(racing.map((store) => store.start()));

      racing.forEach((store, index) => store.put('writer', index));
      racing.forEach((store) => store.save());
      await Promise.all(racing.map((store) => store.whenSaved()));

      const rows = await stored();
      expect(rows).toHaveLength(1);

      const payload = JSON.parse(Buffer.from(rows[0].payload, 'base64').toString('utf-8'));
      expect(payload.base).toBe('kept');
      expect([0, 1, 2, 3, 4]).toContain(payload.writer);

      const reader = makeStore({}, id);
      await reader.start();

      expect(reader.get('base')).toBe('kept');
      expect(reader.get('writer')).toBe(payload.writer);
    });

    it('falls back to an update when another request inserted the row first', async () => {
      const table = new ConflictingInsertTable();
      const store = makeStore({ resolveTable: () => table }, 'a'.repeat(40));

      await store.start();
      store.put('greeting', 'hello');
      store.save();

      await expect(store.whenSaved()).resolves.toBeUndefined();

      // Update found nothing, the insert lost the race, the retry wrote the row
      expect(table.statements).toEqual(['update', 'insert', 'update']);
    });

    it('keeps queued writes after a failed one and reports the failure once', async () => {
      const table = new UnreachableTable();
      const broken = makeStore({ resolveTable: () => table }, 'f'.repeat(40));

      broken.save();

      await expect(broken.whenSaved()).rejects.toThrow(/locked/);

      // The queue drained and the failure was handed over, not left dangling
      await expect(broken.whenSaved()).resolves.toBeUndefined();
      expect(table.statements).toEqual(['update']);
    });
  });

  describe('payload encryption', () => {
    it('stores no plaintext and round-trips through the encrypter', async () => {
      const encrypter = fakeEncrypter('key-one');
      const sealed = { encrypt: true, encrypter: () => encrypter as never };

      const writer = makeStore(sealed);
      await writer.start();
      writer.put('card', '4242424242424242');
      writer.save();
      await writer.whenSaved();

      const [row] = await stored();

      expect(row.payload).not.toContain('4242424242424242');
      expect(row.payload).not.toContain('card');

      const reader = makeStore(sealed, writer.getId());
      await reader.start();

      expect(reader.get('card')).toBe('4242424242424242');
    });

    it("reads another key's payload as a missing session", async () => {
      const writer = makeStore({ encrypt: true, encrypter: () => fakeEncrypter('key-one') as never });
      await writer.start();
      writer.put('card', '4242424242424242');
      writer.save();
      await writer.whenSaved();

      const reader = makeStore({ encrypt: true, encrypter: () => fakeEncrypter('key-two') as never }, writer.getId());
      await reader.start();

      expect(reader.get('card')).toBeUndefined();
    });

    it('insists on an encrypter when encryption is configured', async () => {
      const writer = makeStore({ encrypt: true, encrypter: () => null });

      writer.put('card', '4242424242424242');
      expect(() => writer.save()).not.toThrow();

      await expect(writer.whenSaved()).rejects.toThrow(/encryption key/i);
    });
  });

  describe('through the SessionManager', () => {
    it('builds the database driver and resumes the cookie ID', async () => {
      const manager = new SessionManager({
        driver: 'database',
        lifetime: LIFETIME,
        stores: { database: { driver: 'database', resolveTable: () => connection.table('sessions') } },
      });

      const first = manager.store();
      expect(first).toBeInstanceOf(DatabaseSessionStore);

      await first.start();
      first.put('greeting', 'hello');
      first.save();
      await first.whenSaved();

      const followUp = manager.store(undefined, first.getId());
      await followUp.start();

      expect(followUp.getId()).toBe(first.getId());
      expect(followUp.get('greeting')).toBe('hello');
    });

    it('hands the configured connection and table to the store', async () => {
      const asked: string[] = [];

      const manager = new SessionManager({
        driver: 'database',
        connection: 'session_db',
        table: 'web_sessions',
        stores: {
          database: {
            driver: 'database',
            database: () => ({
              connection(name: string | undefined) {
                asked.push(`connection:${name}`);

                return {
                  table(name: string) {
                    asked.push(`table:${name}`);

                    return connection.table('sessions');
                  },
                };
              },
            }),
          },
        },
      });

      await manager.store().start();

      expect(asked).toEqual(['connection:session_db', 'table:web_sessions']);
    });

    it('reaches the connection through the container the service provider wired', async () => {
      // No `resolveTable`/`database` seam: the store finds the app's `db` itself,
      // the way the file driver finds the configured storage path
      const app = new Application('/test');
      app.instance('config', {
        get: (key: string) => (key === 'session' ? { driver: 'database', lifetime: LIFETIME } : undefined),
      } as never);
      app.register(SessionServiceProvider);
      await app.boot();

      const manager = app.make<SessionManager>('session');
      app.instance('db', {
        connection: () => ({ table: () => connection.table('sessions') }),
      } as never);

      const first = manager.store();
      expect(first).toBeInstanceOf(DatabaseSessionStore);

      await first.start();
      first.put('greeting', 'hello');
      first.save();
      await first.whenSaved();

      const followUp = manager.store(undefined, first.getId());
      await followUp.start();

      expect(followUp.get('greeting')).toBe('hello');
    });

    it('collects garbage through the store the manager builds', async () => {
      const stale = await seed('greeting', 'old');
      await age(stale, (LIFETIME + 1) * 60);

      const manager = new SessionManager({
        driver: 'database',
        lifetime: LIFETIME,
        stores: { database: { driver: 'database', resolveTable: () => connection.table('sessions') } },
      });

      const store = manager.store() as DatabaseSessionStore;

      expect(await store.gc(LIFETIME * 60)).toBe(1);
      expect(await connection.table('sessions').where('id', stale).first()).toBeNull();
    });
  });

  describe('through the test client', () => {
    it('seeds a session withSession() can read back', async () => {
      const manager = new SessionManager({
        driver: 'database',
        lifetime: LIFETIME,
        stores: { database: { driver: 'database', resolveTable: () => connection.table('sessions') } },
      });

      const app = new Application('/test');
      const router = new Router(app);
      app.singleton('router', () => router);
      app.instance('session', manager);

      const kernel = new Kernel(app);
      kernel.use(makeStartSession(manager));
      router.get('/read', (req: any) => req.session().get('cart') ?? 'empty');

      const res = await new TestClient(app, kernel).withSession({ cart: '3 items' }).get('/read');

      expect(res.content).toBe('3 items');
      expect(await stored()).toHaveLength(1);
    });
  });

  describe('through the StartSession middleware', () => {
    let kernel: Kernel;

    beforeEach(() => {
      const manager = new SessionManager({
        driver: 'database',
        lifetime: LIFETIME,
        lottery: [0, 100],
        stores: { database: { driver: 'database', resolveTable: () => connection.table('sessions') } },
      });

      const app = new Application('/test');
      const router = new Router(app);
      app.singleton('router', () => router);
      app.instance('session', manager);

      kernel = new Kernel(app);
      kernel.use(makeStartSession(manager));

      router.get('/write', (req: any) => {
        req.session().put('greeting', 'hello');
        req.session().flash('status', 'Created');

        return 'written';
      });
      router.get('/read', (req: any) => ({
        greeting: req.session().get('greeting') ?? null,
        status: req.session().get('status') ?? null,
      }));
      router.post('/login', (req: any) => {
        req.session().regenerate();
        req.session().put('user', 'ada');

        return 'ok';
      });
    });

    it('carries a session across requests and ages its flash data', async () => {
      const first = await handle(kernel, 'GET', '/write', { headers: { 'user-agent': 'Orchestr Tests' } });
      const sid = cookieValue(first.cookies, 'orchestr_session')!;

      expect(sid).toMatch(/^[a-zA-Z0-9]{40}$/);

      // The row is durable by the time the request has been handled
      const rows = await stored();
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(sid);
      expect(rows[0].user_agent).toBe('Orchestr Tests');

      const cookie = { headers: { cookie: `orchestr_session=${sid}` } };

      const second = await handle(kernel, 'GET', '/read', cookie);
      expect(JSON.parse(second.body)).toEqual({ greeting: 'hello', status: 'Created' });

      const third = await handle(kernel, 'GET', '/read', cookie);
      expect(JSON.parse(third.body)).toEqual({ greeting: 'hello', status: null });
    });

    it('regenerates the ID on login and retires the pre-login row', async () => {
      const guest = await handle(kernel, 'GET', '/write');
      const guestSid = cookieValue(guest.cookies, 'orchestr_session')!;

      const login = await handle(kernel, 'POST', '/login', { headers: { cookie: `orchestr_session=${guestSid}` } });
      const newSid = cookieValue(login.cookies, 'orchestr_session')!;

      expect(newSid).not.toBe(guestSid);
      expect((await stored()).map((row) => row.id)).toEqual([newSid]);

      const authenticated = await handle(kernel, 'GET', '/read', { headers: { cookie: `orchestr_session=${newSid}` } });
      expect(JSON.parse(authenticated.body)).toEqual({ greeting: 'hello', status: null });

      // The old ID no longer resolves to the authenticated session's data
      const stale = await handle(kernel, 'GET', '/read', { headers: { cookie: `orchestr_session=${guestSid}` } });
      expect(JSON.parse(stale.body)).toEqual({ greeting: null, status: null });
    });

    it('starts a fresh session for a request that carries no cookie', async () => {
      const res = await handle(kernel, 'GET', '/read');
      const sid = cookieValue(res.cookies, 'orchestr_session')!;

      expect(JSON.parse(res.body)).toEqual({ greeting: null, status: null });
      expect(sid).toMatch(/^[a-zA-Z0-9]{40}$/);

      const rows = await stored();
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(sid);
    });
  });
});
