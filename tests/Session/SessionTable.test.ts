/**
 * The sessions table and the commands that maintain it
 *
 * Two halves that need no database driver: the schema `session:table` writes
 * out, compiled through every grammar the framework has so the column types and
 * the indexes pruning relies on are pinned per dialect; and the console
 * commands - the generator producing a migration for `database/migrations`, and
 * `session:garbage-collect` pruning through the store's single `gc()` method.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionTableQuery } from '@/Session/Stores/DatabaseSessionStore';
import { SessionGarbageCollectCommand } from '@/Console/Commands/SessionGarbageCollectCommand';
import { SessionTableCommand } from '@/Console/Commands/SessionTableCommand';
import { Blueprint } from '@/Database/Migrations/Blueprint';
import { schemaGrammarForDriver, supportedSchemaGrammarDrivers } from '@/Database/Migrations/Grammars';
import { Application } from '@/Foundation/Application';
import { SessionManager } from '@/Session/SessionManager';
import { defineSessionsTable } from '@/Session/SessionTable';
import { DatabaseSessionStore } from '@/Session/Stores/DatabaseSessionStore';

/**
 * The blueprint `Schema.create('sessions', defineSessionsTable)` builds.
 */
function sessionsBlueprint(): Blueprint {
  const blueprint = new Blueprint('sessions');
  blueprint.isCreate = true;
  defineSessionsTable(blueprint);

  return blueprint;
}

/**
 * Console writers captured into arrays.
 */
function captureOutput(): { logs: string[]; errors: string[]; restore: () => void } {
  const logs: string[] = [];
  const errors: string[] = [];

  const logSpy = vi.spyOn(console, 'log').mockImplementation((message?: unknown) => void logs.push(String(message)));
  const errorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation((message?: unknown) => void errors.push(String(message)));

  return {
    logs,
    errors,
    restore: () => {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    },
  };
}

/**
 * A sessions table double that records the pruning statement it is given.
 */
class RecordingTable implements SessionTableQuery {
  readonly deletes: Array<Array<[string, string, any]>> = [];

  private wheres: Array<[string, string, any]> = [];

  where(column: string, operator?: any, value?: any): this {
    this.wheres.push([column, operator, value]);

    return this;
  }

  async first(): Promise<Record<string, any> | null> {
    return null;
  }

  async insert(): Promise<unknown> {
    return true;
  }

  async update(): Promise<number> {
    return 0;
  }

  async delete(): Promise<number> {
    this.deletes.push(this.wheres);
    this.wheres = [];

    return 3;
  }
}

describe('sessions table schema', () => {
  it('is compiled by every schema grammar the framework has', () => {
    // A new driver means a new grammar; the definition has to speak all of them
    expect(supportedSchemaGrammarDrivers().length).toBeGreaterThan(0);

    for (const driver of supportedSchemaGrammarDrivers()) {
      expect(() => schemaGrammarForDriver(driver).compileCreate(sessionsBlueprint()), driver).not.toThrow();
    }
  });

  it('creates the conventional columns on SQLite', () => {
    const [create, ...indexes] = schemaGrammarForDriver('sqlite').compileCreate(sessionsBlueprint());

    expect(create).toBe(
      'CREATE TABLE "sessions" ("id" VARCHAR(255) NOT NULL PRIMARY KEY, "user_id" INTEGER, ' +
        '"ip_address" VARCHAR(45), "user_agent" TEXT, "payload" TEXT NOT NULL, "last_activity" INTEGER NOT NULL)'
    );
    expect(indexes).toEqual([
      'CREATE INDEX "sessions_user_id_index" ON "sessions" ("user_id")',
      'CREATE INDEX "sessions_last_activity_index" ON "sessions" ("last_activity")',
    ]);
  });

  it('creates a long payload column and a table-level primary key on MySQL', () => {
    const [create, ...indexes] = schemaGrammarForDriver('mysql').compileCreate(sessionsBlueprint());

    expect(create).toContain('`payload` LONGTEXT NOT NULL');
    expect(create).toContain('`id` VARCHAR(255) NOT NULL');
    expect(create).toContain('PRIMARY KEY (`id`)');
    expect(create).toContain('`user_id` BIGINT UNSIGNED');
    expect(create).toContain('`ip_address` VARCHAR(45)');
    expect(indexes).toEqual([
      'CREATE INDEX `sessions_user_id_index` ON `sessions` (`user_id`)',
      'CREATE INDEX `sessions_last_activity_index` ON `sessions` (`last_activity`)',
    ]);
  });

  it('creates a long payload column and a table-level primary key on MariaDB', () => {
    const [create] = schemaGrammarForDriver('mariadb').compileCreate(sessionsBlueprint());

    expect(create).toContain('`payload` LONGTEXT NOT NULL');
    expect(create).toContain('PRIMARY KEY (`id`)');
  });

  it('creates the conventional columns on Postgres', () => {
    const [create, ...indexes] = schemaGrammarForDriver('postgres').compileCreate(sessionsBlueprint());

    expect(create).toContain('"payload" TEXT NOT NULL');
    expect(create).toContain('"user_id" BIGINT');
    expect(create).toContain('PRIMARY KEY ("id")');
    expect(indexes).toEqual([
      'CREATE INDEX "sessions_user_id_index" ON "sessions" ("user_id")',
      'CREATE INDEX "sessions_last_activity_index" ON "sessions" ("last_activity")',
    ]);
  });
});

describe('session:table command', () => {
  let directory: string;
  let app: Application;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orchestr-session-table-'));
    app = new Application(directory);
    output = captureOutput();
  });

  afterEach(() => {
    output.restore();
    rmSync(directory, { recursive: true, force: true });
  });

  it('writes a migration for the sessions table', async () => {
    await new SessionTableCommand(app).handle([], { path: directory });

    const [fileName] = readdirSync(directory);

    expect(fileName).toMatch(/^\d{14}_create_sessions_table\.ts$/);

    const contents = readFileSync(join(directory, fileName), 'utf-8');

    expect(contents).toContain("await schema.create('sessions', (table) => {");
    expect(contents).toContain("table.string('id').primary();");
    expect(contents).toContain("table.foreignId('user_id').nullable().index();");
    expect(contents).toContain("table.string('ip_address', 45).nullable();");
    expect(contents).toContain("table.text('user_agent').nullable();");
    expect(contents).toContain("table.longText('payload');");
    expect(contents).toContain("table.integer('last_activity').index();");
    expect(contents).toContain("await schema.dropIfExists('sessions');");
    expect(output.logs.join('\n')).toContain('Migration created successfully');
  });

  it('defaults to the application migrations directory', async () => {
    const migrations = join(directory, 'database', 'migrations');

    await new SessionTableCommand(app).handle([], {});

    expect(existsSync(migrations)).toBe(true);
    expect(readdirSync(migrations)).toHaveLength(1);
  });
});

describe('session:garbage-collect command', () => {
  let app: Application;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(() => {
    app = new Application('/test');
    output = captureOutput();
  });

  afterEach(() => {
    output.restore();
  });

  /** A manager whose database driver runs against a table double */
  function managerWith(table: SessionTableQuery, overrides: Record<string, any> = {}): SessionManager {
    const manager = new SessionManager({ driver: 'database', lifetime: 120, ...overrides });
    manager.extend('database', (config, id) => new DatabaseSessionStore({ ...config, resolveTable: () => table }, id));

    return manager;
  }

  it('prunes expired rows through the store gc() method', async () => {
    const table = new RecordingTable();
    app.instance('session', managerWith(table));

    await new SessionGarbageCollectCommand(app).handle([], {});

    // One delete, stamped against the configured lifetime in seconds
    expect(table.deletes).toEqual([[['last_activity', '<=', expect.any(Number)]]]);
    expect(output.logs.join('\n')).toContain('Pruned 3 expired session(s)');
  });

  it('honours the configured lifetime', async () => {
    const table = new RecordingTable();
    const before = Math.floor(Date.now() / 1000);
    app.instance('session', managerWith(table, { lifetime: 30 }));

    await new SessionGarbageCollectCommand(app).handle([], {});

    const cutoff = table.deletes[0][0][2];

    expect(cutoff).toBeLessThanOrEqual(before - 30 * 60);
    expect(cutoff).toBeGreaterThanOrEqual(before - 30 * 60 - 5);
  });

  it('prunes stale files for the file driver too', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'orchestr-session-gc-'));
    const stale = join(directory, `sess_${'b'.repeat(40)}`);

    try {
      writeFileSync(stale, JSON.stringify({ expires: 0, data: {} }), 'utf-8');
      const longAgo = new Date(Date.now() - 130 * 60 * 1000);
      utimesSync(stale, longAgo, longAgo);

      app.instance('session', new SessionManager({ driver: 'file', files: directory, lifetime: 120 }));

      await new SessionGarbageCollectCommand(app).handle([], {});

      expect(readdirSync(directory)).toEqual([]);
      expect(output.logs.join('\n')).toContain('Pruned 1 expired session(s)');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('says so when the driver has nothing to collect', async () => {
    app.instance('session', new SessionManager({ driver: 'array' }));

    await new SessionGarbageCollectCommand(app).handle([], {});

    expect(output.errors.join('\n')).toContain('no garbage collector to run');
  });

  it('reports an application with no session manager', async () => {
    await new SessionGarbageCollectCommand(app).handle([], {});

    expect(output.errors.join('\n')).toContain('Cannot run the session garbage collector');
  });

  it('reports a collector that cannot reach the database', async () => {
    class FailingTable extends RecordingTable {
      async delete(): Promise<number> {
        throw new Error('no such table: sessions');
      }
    }

    app.instance('session', managerWith(new FailingTable()));

    await new SessionGarbageCollectCommand(app).handle([], {});

    expect(output.errors.join('\n')).toContain('no such table: sessions');
  });
});
