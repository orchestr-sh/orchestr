/**
 * DatabaseSessionStore
 *
 * Keeps sessions in a database table, mirroring Laravel's
 * Illuminate\Session\Store riding on the DatabaseSessionHandler: the payload
 * travels as the framework's base64-encoded JSON, rows carry a
 * `last_activity` stamp that makes an expired session read as a missing one,
 * and expired rows are pruned through the one `gc()` entry point - reached
 * either by the write lottery (config `lottery`, Laravel's `session.lottery`)
 * or by the `session:garbage-collect` command.
 *
 * Storage is reached through a structural query seam rather than the Database
 * module, the same way DatabaseTokenRepository does it, so the store runs on
 * any connection and any test double without the Session layer depending on
 * the Database layer (DIP). Writes are update-or-insert: an existing row is
 * refreshed in place and a brand-new one is inserted, with the insert's unique
 * constraint settling concurrent requests racing to create the same session -
 * no dialect-specific upsert syntax required.
 *
 * Persistence is asynchronous, so this driver answers lifecycle calls with
 * promises: `await store.start()` reads the row, save() queues the write, and
 * `await store.whenSaved()` drains the queue. The StartSession middleware does
 * all of that for you.
 *
 * Payloads are opaque on disk: base64 JSON by default, and with config
 * `encrypt` on they are sealed through the application encrypter - the same
 * boundary encrypted cookies use - so nothing sensitive is ever stored in
 * plain text.
 *
 * @example
 * ```typescript
 * const store = new DatabaseSessionStore({
 *   driver: 'database',
 *   table: 'sessions',
 *   lifetime: 120,
 *   resolveTable: () => db.connection().table('sessions'),
 * }, id);
 *
 * await store.start();
 * store.put('greeting', 'hello');
 * store.save();
 * await store.whenSaved();
 * ```
 */

import type { Encrypter } from '@/Encryption/Contracts/Encrypter';
import type { SessionRequestDetails } from '@/Session/Contracts/Store';
import { SESSIONS_TABLE, SESSION_USER_AGENT_LIMIT } from '@/Session/SessionTable';
import { getGlobalApp } from '@/Support/helpers';
import { Str } from '@/Support/Str';
import type { SessionStoreConfig } from './BaseSessionStore';
import { BaseSessionStore } from './BaseSessionStore';

/**
 * The fluent slice of the query builder this store issues: `where()`
 * chaining plus the four statements a session row needs. The connection's
 * table builder satisfies it; test doubles can fake it.
 */
export interface SessionTableQuery {
  where(column: string, operator?: any, value?: any): SessionTableQuery;
  first(): Promise<Record<string, any> | null>;
  insert(values: Record<string, any>): Promise<unknown>;
  update(values: Record<string, any>): Promise<number>;
  delete(): Promise<number>;
}

/**
 * Where sessions are stored: `db.connection(name).table(name)` shaped.
 */
export interface SessionTableConnection {
  table(name: string): SessionTableQuery;
}

/**
 * The database manager surface this store needs.
 */
export interface SessionDatabase {
  connection(name?: string): SessionTableConnection;
}

/**
 * The guard surface `user_id` is read from, matching Laravel's check for a
 * bound auth guard rather than an import of the Auth module.
 */
export interface SessionGuardResolver {
  guard(name?: string): { id(): any };
}

export interface DatabaseSessionStoreConfig extends SessionStoreConfig {
  /** Database connection name; the default connection when unset */
  connection?: string | null;
  /** Table holding the sessions; `sessions` by default */
  table?: string;
  /** [hits, opportunities]: share of writes that prune expired rows */
  lottery?: [number, number];
  /** Seal payloads with the application encrypter before storing them */
  encrypt?: boolean;
  /**
   * The sessions table as a per-operation query builder. Injected by tests and
   * by applications that own their connection; otherwise the store resolves
   * the container's `db` lazily.
   */
  resolveTable?: () => SessionTableQuery;
  /** Database manager seam, used when `resolveTable` is not given */
  database?: () => SessionDatabase | null;
  /** Encrypter seam, used when `encrypt` is on */
  encrypter?: () => Encrypter | null;
  /** Seam for the authenticated user's ID (Laravel reads the bound guard) */
  userId?: () => any;
}

/**
 * Laravel's `session.lottery` default: two requests in every hundred.
 */
const DEFAULT_LOTTERY: [number, number] = [2, 100];

export class DatabaseSessionStore extends BaseSessionStore {
  /**
   * The row's payload decoded for the running request, filled in by start()
   */
  private loaded: Record<string, any> | null = null;

  /**
   * Serial queue of the storage mutations save()/regenerate() issued, so
   * they reach the database in the order the request asked for
   */
  private queued: Promise<void> = Promise.resolve();

  /**
   * First failure the queue recorded; whenSaved() reports it
   */
  private failure: unknown = null;

  /**
   * The request whose origin columns the next write records
   */
  private request: SessionRequestDetails | null = null;

  /**
   * The table rows are stored in
   */
  protected readonly sessionsTable: string;

  constructor(
    protected config: DatabaseSessionStoreConfig,
    id: string = Str.random(40)
  ) {
    super(config, id);

    this.sessionsTable = config.table || SESSIONS_TABLE;
  }

  /**
   * Read this session's row, then start like every other store. A store that
   * cannot reach the database fails loudly here rather than handing out a
   * session that silently never persists.
   * Laravel: Store::start() on the DatabaseSessionHandler
   */
  async start(): Promise<void> {
    if (this.isStarted()) {
      return;
    }

    this.loaded = await this.fetch();

    super.start();
  }

  /**
   * Remember the running request so the next write records where the session
   * was used from, the way Laravel hands the request to its handler
   * Laravel: Store::setRequestOnHandler()
   */
  setRequest(request: SessionRequestDetails): void {
    this.request = request;
  }

  /**
   * The payload start() read; kept as-is when it is not expired, so the next
   * save() refreshes the existing row instead of starting over
   */
  protected read(): Record<string, any> | null {
    return this.loaded;
  }

  /**
   * Queue writing the payload plus this request's origin columns under the
   * current session ID. Encoding happens here, synchronously, so the payload
   * is a snapshot of the session at save() time; a seal that cannot be
   * applied surfaces through whenSaved() rather than breaking the response.
   * Laravel: DatabaseSessionHandler::write()
   */
  protected write(attributes: Record<string, any>): void {
    const id = this.getId();
    const columns = this.columnsFor(attributes);

    this.enqueue(async () => {
      await this.persist(id, await columns);

      if (this.hitsLottery()) {
        await this.gc();
      }
    });
  }

  /**
   * Queue deleting the row stored for a session ID
   * Laravel: DatabaseSessionHandler::destroy()
   */
  protected destroy(id: string): void {
    this.enqueue(async () => {
      await this.query().where('id', id).delete();
    });
  }

  /**
   * Delete every row whose last write predates the lifetime and report how
   * many went - the single pruning entry point both the write lottery and
   * `session:garbage-collect` go through.
   * Laravel: DatabaseSessionHandler::gc()
   */
  async gc(seconds: number = this.lifetimeSeconds()): Promise<number> {
    return await this.query()
      .where('last_activity', '<=', this.currentTime() - seconds)
      .delete();
  }

  /**
   * Wait for the queued storage mutations to reach the database, raising the
   * first failure they recorded. The session middleware calls this after the
   * response has been sent; tests and background workers use it directly.
   */
  async whenSaved(): Promise<void> {
    for (;;) {
      const settled = this.queued;

      await settled;

      if (settled === this.queued) {
        break;
      }
    }

    const failure = this.failure;

    this.failure = null;

    if (failure) {
      throw failure;
    }
  }

  /**
   * Load this session's row, treating a row that outlived the lifetime as no
   * row at all - like Laravel's handler returning an empty payload while
   * leaving the stale row for the garbage collector to prune.
   */
  protected async fetch(): Promise<Record<string, any> | null> {
    const row = await this.query().where('id', this.getId()).first();

    if (!row) {
      return null;
    }

    if (this.expired(row.last_activity)) {
      return null;
    }

    return this.decode(row.payload);
  }

  /**
   * Refresh the row, inserting it when there is nothing to refresh: the
   * update-or-insert Laravel's handler performs. A concurrent request that
   * won the race to create the row makes the insert fail on its unique key,
   * and the retry as an update settles the session on one row either way.
   */
  protected async persist(id: string, values: Record<string, any>): Promise<void> {
    if ((await this.query().where('id', id).update(values)) > 0) {
      return;
    }

    try {
      await this.query().insert({ id, ...values });
    } catch {
      await this.query().where('id', id).update(values);
    }
  }

  /**
   * The row's columns for one write: the encoded payload stamped with the
   * current time, plus the request origin and authenticated user when they
   * are known.
   * Laravel: DatabaseSessionHandler::getDefaultPayload()
   */
  protected async columnsFor(attributes: Record<string, any>): Promise<Record<string, any>> {
    const values: Record<string, any> = { payload: this.encode(attributes), last_activity: this.currentTime() };

    if (this.request) {
      values.ip_address = this.request.ip() ?? null;
      values.user_agent = this.truncate(this.request.header('User-Agent'), SESSION_USER_AGENT_LIMIT);
    }

    const userId = await this.userId();

    if (userId !== undefined) {
      values.user_id = userId;
    }

    return values;
  }

  /**
   * The authenticated user's ID, when an application has auth wired up. The
   * column stays null for guest sessions, as in Laravel.
   */
  protected async userId(): Promise<any> {
    if (typeof this.config.userId === 'function') {
      return this.config.userId();
    }

    const auth = this.bound<SessionGuardResolver>('auth');

    if (!auth) {
      return undefined;
    }

    try {
      return await auth.guard().id();
    } catch {
      return undefined;
    }
  }

  /**
   * Encode attributes the way the other stores serialise their payload - JSON -
   * and hand it on base64 like Laravel's handler does, sealing it first when
   * session encryption is configured.
   */
  protected encode(attributes: Record<string, any>): string {
    const json = JSON.stringify(attributes);

    return this.toStorage(this.shouldEncrypt() ? this.requireEncrypter().encryptString(json) : json);
  }

  /**
   * Undo encode(). Anything that cannot be opened or parsed - a payload from
   * a rotated key, a hand-edited row, a truncated write - reads as a missing
   * session rather than throwing, like the corrupt-file case.
   */
  protected decode(stored: unknown): Record<string, any> | null {
    if (typeof stored !== 'string' || stored === '') {
      return null;
    }

    const text = this.fromStorage(stored);

    if (text === null) {
      return null;
    }

    try {
      const payload = this.shouldEncrypt() ? this.requireEncrypter().decryptString(text) : text;
      const parsed = JSON.parse(payload);

      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether the encryption seal is on for this store
   * Laravel: Store::$shouldEncrypt
   */
  protected shouldEncrypt(): boolean {
    return this.config.encrypt === true;
  }

  /**
   * The application encrypter the seal uses: the container's `encrypter`, the
   * same boundary encrypted cookies cross. Encryption with no key configured
   * is a hard error - the alternative is storing secrets in plain text while
   * believing they are sealed.
   */
  protected requireEncrypter(): Encrypter {
    const resolved = typeof this.config.encrypter === 'function' ? this.config.encrypter() : null;
    const encrypter = resolved ?? this.bound<Encrypter>('encrypter');

    if (!encrypter) {
      throw new Error(
        'Encrypted sessions need an encryption key: register the EncryptionServiceProvider ' +
          'or provide an `encrypter` seam in the session store config.'
      );
    }

    return encrypter;
  }

  /**
   * A fresh query builder for the sessions table, resolved per operation so
   * connections established after this store was built are still found
   * Laravel: DatabaseSessionHandler::getQuery()
   */
  protected query(): SessionTableQuery {
    if (typeof this.config.resolveTable === 'function') {
      return this.config.resolveTable();
    }

    const database = typeof this.config.database === 'function' ? this.config.database() : this.database();

    if (!database) {
      throw new Error(
        `The [database] session driver needs a connection for the [${this.sessionsTable}] table. Register the ` +
          'DatabaseServiceProvider or provide a `resolveTable`/`database` seam in the session store config.'
      );
    }

    return database.connection(this.config.connection ?? undefined).table(this.sessionsTable);
  }

  /**
   * The container's database manager when the application has one
   */
  protected database(): SessionDatabase | null {
    return this.bound<SessionDatabase>('db');
  }

  /**
   * Resolve a container binding without failing when the application or the
   * service is absent - session stores are built before every subsystem is up
   */
  protected bound<T>(name: string): T | null {
    const app = getGlobalApp();

    if (!app || !app.bound(name)) {
      return null;
    }

    try {
      return app.make<T>(name);
    } catch {
      return null;
    }
  }

  /**
   * Queue a storage mutation behind the ones already pending and keep failures
   * on the store instead of raising them unobserved
   */
  private enqueue(mutate: () => Promise<void>): void {
    this.queued = this.queued.then(async () => {
      try {
        await mutate();
      } catch (error) {
        this.failure ??= error;
      }
    });
  }

  /**
   * Whether this write also prunes expired rows, on the configured odds
   * Laravel: StartSession::configHitsLottery()
   */
  protected hitsLottery(): boolean {
    const [hits, opportunities] = this.lottery();

    return hits > 0 && opportunities > 0 && Math.floor(Math.random() * opportunities) + 1 <= hits;
  }

  /**
   * The [hits, opportunities] pair from config, Laravel's `[2, 100]` by
   * default; a zero-hit lottery turns pruning off entirely
   */
  protected lottery(): [number, number] {
    const configured = this.config.lottery ?? DEFAULT_LOTTERY;
    const [hits, opportunities] = Array.isArray(configured) ? configured : DEFAULT_LOTTERY;

    return [Number(hits) || 0, Number(opportunities) || 0];
  }

  /**
   * Whether a row's activity stamp has outlived the session lifetime
   * Laravel: DatabaseSessionHandler::expired()
   */
  protected expired(lastActivity: unknown): boolean {
    const seconds = Number(lastActivity);

    return !Number.isFinite(seconds) || seconds < this.currentTime() - this.lifetimeSeconds();
  }

  protected lifetimeSeconds(): number {
    return Number(this.config.lifetime ?? 120) * 60;
  }

  protected currentTime(): number {
    return Math.floor(Date.now() / 1000);
  }

  /**
   * UTF-8 bytes to base64 text, the encoding Laravel's handler stores under
   */
  protected toStorage(text: string): string {
    return Buffer.from(text, 'utf-8').toString('base64');
  }

  protected fromStorage(encoded: string): string | null {
    try {
      const decoded = Buffer.from(encoded, 'base64').toString('utf-8');

      return decoded === '' && encoded !== '' ? null : decoded;
    } catch {
      return null;
    }
  }

  /**
   * Shorten to N code points, like Laravel's `mb_substr()` on user agents
   */
  protected truncate(value: string | undefined | null, limit: number): string | null {
    if (value === undefined || value === null) {
      return null;
    }

    const characters = Array.from(String(value));

    return characters.length > limit ? characters.slice(0, limit).join('') : String(value);
  }
}
