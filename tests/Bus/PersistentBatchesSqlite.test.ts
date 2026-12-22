/**
 * Persistent job batches against a real SQLite database
 *
 * The ticket 057 acceptance criteria in integration form: several *independent*
 * application/repository/worker instances - each with its own DatabaseManager,
 * queue manager, and callback registry - stand in for separate processes over
 * one file-backed SQLite database. They prove that a dispatched batch is
 * readable from a fresh instance, that worker success and final-failure paths
 * update the persisted counts exactly once (retries do not), that concurrent
 * completion cannot go negative or fire completion callbacks twice, and that
 * cancellation, `add`, `Bus.findBatch`, and pruning (including the
 * `queue:prune-batches` command) all operate on stored state.
 *
 * Runs only when the better-sqlite3 driver is installed (see
 * tests/Database/support.ts for the probe rationale).
 */

import { WITH_BETTER_SQLITE } from '@tests/Database/support';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseBatchRepository } from '@/Bus/DatabaseBatchRepository';
import { Dispatcher } from '@/Bus/Dispatcher';
import { QueuePruneBatchesCommand } from '@/Console/Commands/QueuePruneBatchesCommand';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Application } from '@/Foundation/Application';
import { DatabaseDriver } from '@/Queue/Drivers/DatabaseDriver';
import { Job } from '@/Queue/Job';
import { QueueManager } from '@/Queue/QueueManager';
import { Worker } from '@/Queue/Workers/Worker';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

class ImportRow extends Job {
  public static runs = 0;

  constructor(public row: number = 1) {
    super();
  }

  async handle(): Promise<void> {
    ImportRow.runs += 1;
  }
}

class FlakyRow extends Job {
  public static attempts = 0;

  public tries = 3;
  public backoff = 0;

  async handle(): Promise<void> {
    FlakyRow.attempts += 1;

    if (FlakyRow.attempts < 2) {
      throw new Error('transient');
    }
  }
}

class BrokenRow extends Job {
  public tries = 1;

  async handle(): Promise<void> {
    throw new Error('permanent');
  }
}

const FIXTURE_JOBS = [ImportRow, FlakyRow, BrokenRow];

const SCHEMA = [
  `CREATE TABLE jobs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     queue TEXT NOT NULL,
     payload TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     reserved_at INTEGER,
     available_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE job_batches (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     total_jobs INTEGER NOT NULL,
     pending_jobs INTEGER NOT NULL,
     failed_jobs INTEGER NOT NULL,
     failed_job_ids TEXT NOT NULL,
     options TEXT,
     cancelled_at INTEGER,
     created_at INTEGER NOT NULL,
     finished_at INTEGER
   )`,
  // WAL lets the simulated processes read while another holds a write lock;
  // writer/writer contention is retried by the repository.
  'PRAGMA journal_mode = WAL',
];

interface Process {
  label: string;
  app: Application;
  db: DatabaseManager;
  manager: QueueManager;
  bus: Dispatcher;
  worker: Worker;
}

let processes: Process[] = [];
let dbFile: string;
let dbDir: string;
let counter = 0;

/** Boot an application wired to the shared database file (a "process") */
async function startProcess(): Promise<Process> {
  const label = `p${counter++}`;
  const adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: dbFile });
  await adapter.connect();

  const db = new DatabaseManager({
    default: 'batching',
    connections: {
      batching: { adapter: 'drizzle', driver: 'better-sqlite3', database: dbFile },
    },
  });
  db.registerAdapter('drizzle', () => adapter);

  const app = new Application(`/test-batching-${label}`);
  app.instance('db', db);

  // Fail fast on writer contention: better-sqlite3's default busy timeout
  // blocks the (shared) event loop for seconds, which would starve the other
  // simulated processes instead of letting the repository retry loop take
  // turns. Lock errors are retried by DatabaseBatchRepository/Connection.
  await db.connection().query('PRAGMA busy_timeout = 0');

  // queue.batching selects the repository connection/table, exactly like the
  // shipped config.
  const manager = new QueueManager(
    {
      default: 'queue',
      connections: {
        queue: { driver: 'database', table: 'jobs', queue: 'default' },
      },
      batching: { database: 'batching', table: 'job_batches' },
    },
    app
  );
  manager.registerDriver('database', (config) => new DatabaseDriver(config, app));
  app.instance('queue', manager);

  const bus = new Dispatcher(app);
  app.instance('bus', bus);

  const worker = new Worker(manager, app);
  const process = { label, app, db, manager, bus, worker };
  processes.push(process);

  return process;
}

/** Register the fixture jobs so this process' worker can run them */
function withJobs(proc: Process): Process {
  for (const jobClass of FIXTURE_JOBS) {
    proc.manager.registerJob(jobClass.name, jobClass as any);
  }
  return proc;
}

function raw(fn: (connection: ReturnType<DatabaseManager['connection']>) => Promise<any>): Promise<any> {
  return fn(processes[0].db.connection());
}

beforeEach(async () => {
  ImportRow.runs = 0;
  FlakyRow.attempts = 0;
  counter = 0;
  processes = [];

  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestr-batches-'));
  dbFile = path.join(dbDir, 'batching.sqlite');

  // Silence the worker's expected failure chatter; assertions cover it.
  vi.spyOn(console, 'error').mockImplementation(() => {});

  const boot = await startProcess();
  for (const statement of SCHEMA) {
    await boot.db.connection().query(statement);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();

  for (const proc of processes) {
    await proc.db.disconnect();
  }

  fs.rmSync(dbDir, { recursive: true, force: true });
});

async function batchRows(): Promise<any[]> {
  return (await raw((connection) => connection.table('job_batches').get())) as any[];
}

describe.skipIf(!WITH_BETTER_SQLITE)('persistent batches (better-sqlite3)', () => {
  it('stores the batch on the configured table before dispatching', async () => {
    const dispatcher = processes[0];

    const batch = await dispatcher.bus
      .batch([new ImportRow(1), new ImportRow(2)])
      .name('CSV Import')
      .allowFailures()
      .withOption('tenant', 'acme')
      .dispatch();

    const rows = await batchRows();
    expect(rows).toHaveLength(1);

    const row = rows[0];
    expect(row.id).toBe(batch.id);
    expect(row.name).toBe('CSV Import');
    expect(row.total_jobs).toBe(2);
    expect(row.pending_jobs).toBe(2);
    expect(row.failed_jobs).toBe(0);
    expect(row.finished_at).toBeNull();
    expect(JSON.parse(row.failed_job_ids)).toEqual([]);

    const options = JSON.parse(row.options);
    expect(options.allowFailures).toBe(true);
    expect(options.tenant).toBe('acme');

    // Every queued payload carries the batch id
    const jobs = (await raw((connection) => connection.table('jobs').get())) as any[];
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect(JSON.parse(job.payload).batchId).toBe(batch.id);
    }
  });

  it('a dispatched batch is retrievable by id from a fresh application instance', async () => {
    const dispatcher = processes[0];
    const batch = await dispatcher.bus
      .batch([new ImportRow(1), new ImportRow(2)])
      .name('Reports')
      .then('r:done')
      .dispatch();

    // A second process advances the stored record
    const workerProcess = await startProcess();
    const loaded = (await workerProcess.bus.findBatch(batch.id))!;
    await loaded.recordSuccessfulJob('job-1');
    await loaded.recordSuccessfulJob('job-2');

    // A third, brand-new application reads the finished record
    const reader = await startProcess();
    const fresh = (await reader.bus.findBatch(batch.id))!;

    expect(fresh.name).toBe('Reports');
    expect(fresh.totalJobs).toBe(2);
    expect(fresh.pendingJobs).toBe(0);
    expect(fresh.processedJobs).toBe(2);
    expect(fresh.progress()).toBe(100);
    expect(fresh.finished()).toBe(true);
    expect(fresh.options.then).toEqual(['r:done']);
    expect(reader.bus.batchRepository()).toBeInstanceOf(DatabaseBatchRepository);
  });

  it('worker success updates persistent counts exactly once across processes', async () => {
    const dispatcher = processes[0];
    const thenRuns: number[] = [];
    const finallyRuns: number[] = [];

    const batch = await dispatcher.bus
      .batch([new ImportRow(1), new ImportRow(2)])
      .then('done')
      .finally('final')
      .dispatch();

    // Worker process: its own app/manager/registry over the same database
    const workerProcess = withJobs(await startProcess());
    workerProcess.bus.registerBatchCallback('done', (b) => thenRuns.push(b.progress()));
    workerProcess.bus.registerBatchCallback('final', (b) => finallyRuns.push(b.pendingJobs));

    expect(await workerProcess.worker.runOnce('queue', 'default')).toBe(true);
    expect(await workerProcess.worker.runOnce('queue', 'default')).toBe(true);
    expect(await workerProcess.worker.runOnce('queue', 'default')).toBe(false);

    const fresh = (await dispatcher.bus.findBatch(batch.id))!;
    expect(fresh.pendingJobs).toBe(0);
    expect(fresh.finished()).toBe(true);
    expect(thenRuns).toEqual([100]);
    expect(finallyRuns).toEqual([0]);
    expect(ImportRow.runs).toBe(2);
  });

  it('ordinary retry attempts do not complete a job in the batch', async () => {
    const dispatcher = processes[0];
    const batch = await dispatcher.bus.batch([new FlakyRow()]).dispatch();

    const workerProcess = withJobs(await startProcess());

    // First attempt fails and is released: persisted counts untouched.
    await workerProcess.worker.runOnce('queue', 'default');
    let fresh = await dispatcher.bus.findBatch(batch.id);
    expect(fresh!.pendingJobs).toBe(1);
    expect(fresh!.failedJobs).toBe(0);
    expect(fresh!.finished()).toBe(false);

    // Final attempt succeeds and completes the batch.
    await workerProcess.worker.runOnce('queue', 'default');
    fresh = await dispatcher.bus.findBatch(batch.id);
    expect(fresh!.pendingJobs).toBe(0);
    expect(fresh!.finished()).toBe(true);
  });

  it('a final failure records the failed job and cancels a strict batch', async () => {
    const dispatcher = processes[0];
    const catchRuns: string[] = [];
    const thenRuns = vi.fn();

    const batch = await dispatcher.bus
      .batch([new BrokenRow(), new ImportRow(3)])
      .catch('failed')
      .then('done')
      .dispatch();

    const workerProcess = withJobs(await startProcess());
    workerProcess.bus.registerBatchCallback('failed', () => catchRuns.push('catch'));
    workerProcess.bus.registerBatchCallback('done', thenRuns);

    await workerProcess.worker.runOnce('queue', 'default'); // BrokenRow fails for good
    await workerProcess.worker.runOnce('queue', 'default'); // ImportRow succeeds

    const fresh = (await dispatcher.bus.findBatch(batch.id))!;
    expect(fresh.failedJobs).toBe(1);
    expect(fresh.failedJobIds).toHaveLength(1);
    expect(fresh.cancelled()).toBe(true);
    expect(fresh.finished()).toBe(true);
    // Laravel accounting: the failed job stays pending; successes drain the rest.
    expect(fresh.pendingJobs).toBe(1);
    expect(catchRuns).toEqual(['catch']);
    expect(thenRuns).not.toHaveBeenCalled();

    // The raw row kept the failed job id list as JSON
    const rows = await batchRows();
    expect(JSON.parse(rows[0].failed_job_ids)).toEqual([expect.any(String)]);
  });

  it('allowFailures batches persist failures without cancelling, then complete via finally', async () => {
    const dispatcher = processes[0];
    const failureRuns: string[] = [];
    const finallyRuns = vi.fn();

    const batch = await dispatcher.bus
      .batch([new BrokenRow(), new ImportRow(1)])
      .allowFailures()
      .failure('per-failure')
      .finally('final')
      .dispatch();

    const workerProcess = withJobs(await startProcess());
    workerProcess.bus.registerBatchCallback('per-failure', () => failureRuns.push('failure'));
    workerProcess.bus.registerBatchCallback('final', finallyRuns);

    await workerProcess.worker.runOnce('queue', 'default');
    await workerProcess.worker.runOnce('queue', 'default');

    const fresh = (await dispatcher.bus.findBatch(batch.id))!;
    expect(fresh.cancelled()).toBe(false);
    expect(fresh.failedJobs).toBe(1);
    expect(fresh.hasFailures()).toBe(true);
    expect(fresh.pendingJobs).toBe(1);
    expect(failureRuns).toEqual(['failure']);
    expect(finallyRuns).toHaveBeenCalledTimes(1);
  });

  it('concurrent updates from independent connections cannot go negative or double-fire', async () => {
    const dispatcher = processes[0];
    const thenRuns: string[] = [];
    const recorders: Process[] = [];

    for (let index = 0; index < 4; index += 1) {
      const recorder = await startProcess();
      recorder.bus.registerBatchCallback('done', (b) => thenRuns.push(b.id));
      recorders.push(recorder);
    }

    const pending = dispatcher.bus
      .batch([new ImportRow(1), new ImportRow(2), new ImportRow(3)])
      .add(new ImportRow(4))
      .then('done');
    const batch = await pending.dispatch();

    // Four processes record the four jobs' successes at the same time.
    await Promise.all(
      recorders.map(async (recorder, index) => {
        const loaded = (await recorder.bus.findBatch(batch.id))!;
        await loaded.recordSuccessfulJob(`job-${index + 1}`);
      })
    );

    const fresh = (await dispatcher.bus.findBatch(batch.id))!;
    expect(fresh.totalJobs).toBe(4);
    expect(fresh.pendingJobs).toBe(0);
    expect(fresh.finished()).toBe(true);
    expect(thenRuns).toEqual([batch.id]);

    // Late records against an already-drained batch: inert, no negatives, no
    // second completion.
    const late = (await dispatcher.bus.findBatch(batch.id))!;
    await late.recordSuccessfulJob('job-9');
    await late.recordFailedJob('job-9', new Error('late'));
    const final = (await dispatcher.bus.findBatch(batch.id))!;
    expect(final.pendingJobs).toBe(0);
    expect(final.failedJobs).toBe(0);
    expect(thenRuns).toHaveLength(1);
  });

  it('a second process can add jobs to a persisted batch, and closed batches refuse adds', async () => {
    const dispatcher = processes[0];
    const batch = await dispatcher.bus
      .batch([new ImportRow(1)])
      .name('extensible')
      .dispatch();

    const adder = withJobs(await startProcess());
    const loaded = (await adder.bus.findBatch(batch.id))!;
    const extended = await loaded.add([new ImportRow(2), new ImportRow(3)]);

    expect(extended.totalJobs).toBe(3);
    expect(extended.pendingJobs).toBe(3);

    const jobs = (await raw((connection) => connection.table('jobs').get())) as any[];
    expect(jobs).toHaveLength(3);
    expect(jobs.map((job) => JSON.parse(job.payload).batchId)).toEqual([batch.id, batch.id, batch.id]);

    // Cancelling from one process closes the batch for every process
    const canceller = await startProcess();
    const toCancel = (await canceller.bus.findBatch(batch.id))!;
    await toCancel.cancel();

    const afterCancel = (await dispatcher.bus.findBatch(batch.id))!;
    expect(afterCancel.cancelled()).toBe(true);
    expect(afterCancel.finished()).toBe(true);
    await expect(afterCancel.add(new ImportRow(4))).rejects.toThrow(/cancelled batch/);
    await expect(loaded.add(new ImportRow(4))).rejects.toThrow(/cancelled batch/);
  });

  it('Bus.findBatch and the repository listing operate on persisted state', async () => {
    const dispatcher = processes[0];
    const first = await dispatcher.bus
      .batch([new ImportRow(1)])
      .name('first')
      .dispatch();
    await dispatcher.bus
      .batch([new ImportRow(2)])
      .name('second')
      .dispatch();

    const reader = await startProcess();
    const repository = reader.bus.batchRepository();
    const listed = await repository.get(10);
    expect(listed).toHaveLength(2);
    expect(listed.map((batch) => batch.name).sort()).toEqual(['first', 'second']);

    // Cursor: only ids strictly below the given one (newest-first paging)
    const newest = listed[0];
    const page = await repository.get(10, newest.id);
    expect(page.map((batch) => batch.name)).toEqual([listed[1].name]);

    expect(await reader.bus.findBatch('nope')).toBeNull();
  });

  it('pruning removes aged finished/cancelled/unfinished rows (repository + command)', async () => {
    const dispatcher = processes[0];
    const finished = await dispatcher.bus
      .batch([new ImportRow(1)])
      .name('finished')
      .dispatch();
    const cancelled = await dispatcher.bus
      .batch([new ImportRow(2)])
      .name('cancelled')
      .dispatch();
    const stale = await dispatcher.bus
      .batch([new ImportRow(3)])
      .name('stale')
      .dispatch();
    const runner = await dispatcher.bus
      .batch([new ImportRow(4)])
      .name('runner')
      .dispatch();

    await (await dispatcher.bus.findBatch(finished.id))!.recordSuccessfulJob('job-1');
    await (await dispatcher.bus.findBatch(cancelled.id))!.cancel();

    // Age the finished and cancelled records beyond a one-hour horizon.
    const old = Math.floor(Date.now() / 1000) - 7200;
    await raw((connection) =>
      connection
        .table('job_batches')
        .whereIn('id', [finished.id, cancelled.id])
        .update({ created_at: old, finished_at: old })
    );

    // Age the stale unfinished batch's creation only.
    await raw((connection) => connection.table('job_batches').where('id', '=', stale.id).update({ created_at: old }));

    const reader = await startProcess();
    const repository = reader.bus.batchRepository();
    const oneHourAgo = new Date(Date.now() - 3600 * 1000);

    // finished_at-based prune takes finished + cancelled (cancel sets both)
    expect(await repository.prune(oneHourAgo)).toBe(2);
    // unfinished prune catches the aged never-finished batch, leaving the
    // freshly dispatched runner alone
    expect(await repository.pruneUnfinished(oneHourAgo)).toBe(1);

    expect((await batchRows()).map((row) => row.name)).toEqual(['runner']);

    // ...and the queue:prune-batches command over the same repository: an
    // aged finished batch is removed while the live runner survives.
    const doomed = await reader.bus
      .batch([new ImportRow(9)])
      .name('doomed')
      .dispatch();
    await (await reader.bus.findBatch(doomed.id))!.recordSuccessfulJob('job-9');
    await raw((connection) => connection.table('job_batches').where('id', '=', doomed.id).update({ finished_at: old }));

    const command = new QueuePruneBatchesCommand(reader.app);
    await command.handle([], { hours: 1 });

    expect((await batchRows()).map((row) => row.name)).toEqual(['runner']);

    // cancelled-specific pruning: cancel a fresh batch, age its columns, and
    // pruneCancelled sweeps it.
    const killable = await reader.bus
      .batch([new ImportRow(10)])
      .name('killable')
      .dispatch();
    await (await reader.bus.findBatch(killable.id))!.cancel();
    await raw((connection) =>
      connection.table('job_batches').where('id', '=', killable.id).update({ created_at: old })
    );
    expect(await repository.pruneCancelled(oneHourAgo)).toBe(1);
    expect((await batchRows()).map((row) => row.name)).toEqual(['runner']);
  });
});
