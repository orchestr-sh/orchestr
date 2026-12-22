/**
 * Persistent queue batches
 *
 * Proves ticket 057's dispatch/worker integration against the batch
 * repository surface: batches are stored before jobs dispatch, payloads carry
 * the batch id, and every worker terminal path (success, self-fail, final
 * failure, deleted job) updates the same record exactly once. Retries never
 * touch the pending count, cancel/allowFailures follow Laravel's accounting,
 * completion callbacks fire once under concurrent recorders, and jobs may
 * only be added to live batches. Callbacks move between processes as
 * registered names - no function is ever serialized.
 *
 * The SQLite sibling suite covers true cross-instance persistence; here the
 * shared storage is the in-memory repository, with separate Application
 * instances standing in for separate processes.
 */

import { TestQueueDriver } from '@tests/Queue/support/TestQueueDriver';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredBatchRow } from '@/Bus/InMemoryBatchRepository';
import { BatchFactory } from '@/Bus/BatchFactory';
import { BATCH_REPOSITORY, resolveBatchRepository } from '@/Bus/BatchRepositoryResolver';
import { Dispatcher } from '@/Bus/Dispatcher';
import { BatchCanceled } from '@/Bus/Events/BatchCanceled';
import { BatchDispatched } from '@/Bus/Events/BatchDispatched';
import { BatchFinished } from '@/Bus/Events/BatchFinished';
import { InMemoryBatchRepository } from '@/Bus/InMemoryBatchRepository';
import { Application } from '@/Foundation/Application';
import { SyncDriver } from '@/Queue/Drivers/SyncDriver';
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

class SelfFailedRow extends Job {
  async handle(): Promise<void> {
    this.fail(new Error('gave up'));
    this.delete();
  }
}

class MissingBatchRow extends Job {
  public static notFoundCalls = 0;

  handleBatchNotFound(): void {
    MissingBatchRow.notFoundCalls += 1;
  }

  async handle(): Promise<void> {}
}

const FIXTURE_JOBS = [ImportRow, FlakyRow, BrokenRow, SelfFailedRow, MissingBatchRow];

interface Process {
  app: Application;
  driver: TestQueueDriver;
  manager: QueueManager;
  bus: Dispatcher;
  worker: Worker;
  events: any[];
  repository: InMemoryBatchRepository;
  store: Map<string, StoredBatchRow>;
}

/**
 * Build a standalone application (a stand-in "process"). Passing `store`/
 * `driver` shares the batch rows and the queue table with another process -
 * the in-process analogue of several applications talking to one database.
 * Each process keeps its own repository instance and callback registry, just
 * as separate OS processes would.
 */
function createProcess(siblings: { store?: Map<string, StoredBatchRow>; driver?: TestQueueDriver } = {}): Process {
  const app = new Application('/test-batching');
  const queueDriver = siblings.driver ?? new TestQueueDriver();
  const manager = new QueueManager(
    { default: 'test', connections: { test: { driver: 'test', queue: 'default' } } },
    app
  );
  const events: any[] = [];

  manager.registerDriver('test', () => queueDriver);

  // Real processes know their job classes at boot
  for (const jobClass of FIXTURE_JOBS) {
    manager.registerJob(jobClass.name, jobClass as any);
  }

  app.instance('queue', manager);

  const repository = new InMemoryBatchRepository(new BatchFactory(app), siblings.store);
  app.instance(BATCH_REPOSITORY, repository);

  const bus = new Dispatcher(app);
  app.instance('bus', bus);

  // Capture bus events without pulling the full event system in
  app.instance('events', { dispatch: async (event: any) => events.push(event) });

  return {
    app,
    driver: queueDriver,
    manager,
    bus,
    worker: new Worker(manager, app),
    events,
    repository,
    store: repository.storage,
  };
}

beforeEach(() => {
  ImportRow.runs = 0;
  FlakyRow.attempts = 0;
  MissingBatchRow.notFoundCalls = 0;
});

// ---------------------------------------------------------------------------

describe('persistent batches', () => {
  it('stores the batch before dispatch and attaches the batch id to every payload', async () => {
    const proc = createProcess();
    const repository = resolveBatchRepository(proc.app);

    const batch = await proc.bus
      .batch([new ImportRow(1), new ImportRow(2)])
      .name('CSV Import')
      .allowFailures()
      .dispatch();

    // Stored record: correct counts and options, readable without the
    // original instance.
    const stored = await repository.find(batch.id);

    expect(stored).not.toBeNull();
    expect(stored!.id).toBe(batch.id);
    expect(stored!.totalJobs).toBe(2);
    expect(stored!.pendingJobs).toBe(2);
    expect(stored!.name).toBe('CSV Import');
    expect(stored!.allowsFailures()).toBe(true);
    expect(stored!.finished()).toBe(false);

    // Both jobs pushed, each payload carrying the batch id; a later plain
    // dispatch carries none.
    expect(proc.driver.jobs).toHaveLength(2);
    expect(proc.driver.jobs.every((job) => proc.driver.payloadOf(job.id)!.batchId === batch.id)).toBe(true);

    await proc.manager.dispatch(new ImportRow(3));
    const plain = proc.driver.jobs[2];
    expect(proc.driver.payloadOf(plain.id)!.batchId).toBeNull();

    // BatchDispatched fired on the dispatching application
    expect(proc.events.some((event) => event instanceof BatchDispatched)).toBe(true);
  });

  it('persists only serializable (named) callbacks in the batch options', async () => {
    const proc = createProcess();
    const repository = resolveBatchRepository(proc.app);

    const batch = await proc.bus
      .batch([new ImportRow(1)])
      .then('csv:done')
      .then(() => {})
      .catch('csv:failed')
      .finally(() => {})
      .progress('csv:progress')
      .withOption('tenant', 'acme')
      .dispatch();

    const stored = (await repository.find(batch.id))!;

    // The loaded options are pure JSON: names, no functions.
    expect(stored.options.then).toEqual(['csv:done']);
    expect(stored.options.catch).toEqual(['csv:failed']);
    expect(stored.options.finally).toBeUndefined();
    expect(stored.options.progress).toEqual(['csv:progress']);
    expect(stored.options.tenant).toBe('acme');
    expect(JSON.stringify(stored.options)).not.toContain('function');
  });

  it('worker success updates the persisted counts and fires then/finally once', async () => {
    const dispatcherProcess = createProcess();

    // A separate application (process) shares the batch storage and the queue
    // table, and registered the named callbacks at boot.
    const workerProcess = createProcess({ store: dispatcherProcess.store, driver: dispatcherProcess.driver });
    const thenRuns: number[] = [];
    const finallyRuns: number[] = [];
    const progressRuns: number[] = [];
    workerProcess.bus.registerBatchCallback('done', (batch) => thenRuns.push(batch.progress()));
    workerProcess.bus.registerBatchCallback('final', (batch) => finallyRuns.push(batch.pendingJobs));
    workerProcess.bus.registerBatchCallback('step', () => progressRuns.push(1));

    // Closures registered on the dispatching process are its own; the worker
    // process runs the named registrations.
    const localThen = vi.fn();

    const batch = await dispatcherProcess.bus
      .batch([new ImportRow(1), new ImportRow(2)])
      .then('done')
      .finally('final')
      .progress('step')
      .then(localThen)
      .dispatch();

    await workerProcess.worker.runOnce('test', 'default');
    await workerProcess.worker.runOnce('test', 'default');

    const fresh = await dispatcherProcess.bus.findBatch(batch.id);

    expect(fresh!.pendingJobs).toBe(0);
    expect(fresh!.processedJobs).toBe(2);
    expect(fresh!.progress()).toBe(100);
    expect(fresh!.finished()).toBe(true);
    expect(fresh!.finishedAt).toBeInstanceOf(Date);
    expect(thenRuns).toEqual([100]);
    expect(finallyRuns).toEqual([0]);
    expect(progressRuns).toHaveLength(2);
    // The dispatching process never recorded anything: its closures stayed local
    expect(localThen).not.toHaveBeenCalled();
    expect(workerProcess.events.filter((event) => event instanceof BatchFinished)).toHaveLength(1);
    expect(ImportRow.runs).toBe(2);
  });

  it('retry attempts do not complete a job in the batch', async () => {
    const proc = createProcess();
    const batch = await proc.bus.batch([new FlakyRow()]).dispatch();

    // First attempt fails and is released for retry: nothing is recorded.
    await proc.worker.runOnce('test', 'default');

    let fresh = await proc.bus.findBatch(batch.id);
    expect(fresh!.pendingJobs).toBe(1);
    expect(fresh!.failedJobs).toBe(0);
    expect(fresh!.finished()).toBe(false);

    // Second attempt succeeds and completes the batch exactly once.
    await proc.worker.runOnce('test', 'default');

    fresh = await proc.bus.findBatch(batch.id);
    expect(fresh!.pendingJobs).toBe(0);
    expect(fresh!.failedJobs).toBe(0);
    expect(fresh!.finished()).toBe(true);
  });

  it('a final failure cancels a strict batch, fires catch once, and never then', async () => {
    const proc = createProcess();
    const thenRuns = vi.fn();
    const catchRuns: Array<{ error?: Error }> = [];
    const finallyRuns = vi.fn();
    proc.bus.registerBatchCallback('then', thenRuns);
    proc.bus.registerBatchCallback('catch', (_batch, error) => catchRuns.push({ error }));
    proc.bus.registerBatchCallback('finally', finallyRuns);

    const batch = await proc.bus
      .batch([new BrokenRow(), new ImportRow(7)])
      .then('then')
      .catch('catch')
      .finally('finally')
      .dispatch();

    await proc.worker.runOnce('test', 'default'); // the broken job

    let fresh = await proc.bus.findBatch(batch.id);
    expect(fresh!.failedJobs).toBe(1);
    expect(fresh!.failedJobIds).toEqual([expect.any(String)]);
    expect(fresh!.cancelled()).toBe(true);
    expect(fresh!.finished()).toBe(true);
    expect(catchRuns).toHaveLength(1);
    expect(catchRuns[0].error).toBeInstanceOf(Error);
    expect(catchRuns[0].error!.message).toBe('permanent');
    expect(proc.events.filter((event) => event instanceof BatchCanceled)).toHaveLength(1);

    // The healthy job still runs. Laravel keeps failed jobs counted as
    // pending, so the cancelled batch drains to pending === failed: the
    // success callback never fires, catch fires only once, and finally runs
    // when every job has run exactly once.
    await proc.worker.runOnce('test', 'default');

    fresh = await proc.bus.findBatch(batch.id);
    expect(fresh!.pendingJobs).toBe(1);
    expect(fresh!.failedJobs).toBe(1);
    expect(thenRuns).not.toHaveBeenCalled();
    expect(catchRuns).toHaveLength(1);
    expect(finallyRuns).toHaveBeenCalledTimes(1);
  });

  it('allowFailures batches keep running, count failures, and fire failure callbacks per job', async () => {
    const proc = createProcess();
    const catchRuns = vi.fn();
    const failureRuns = vi.fn();
    const finallyRuns = vi.fn();
    proc.bus.registerBatchCallback('catch', catchRuns);
    proc.bus.registerBatchCallback('failure', failureRuns);
    proc.bus.registerBatchCallback('finally', finallyRuns);

    const batch = await proc.bus
      .batch([new BrokenRow(), new ImportRow(2)])
      .allowFailures()
      .catch('catch')
      .failure('failure')
      .finally('finally')
      .dispatch();

    await proc.worker.runOnce('test', 'default');
    await proc.worker.runOnce('test', 'default');

    const fresh = (await proc.bus.findBatch(batch.id))!;
    expect(fresh.cancelled()).toBe(false);
    expect(fresh.failedJobs).toBe(1);
    expect(fresh.pendingJobs).toBe(1); // the failure stays pending (Laravel semantics)
    expect(fresh.hasFailures()).toBe(true);
    expect(catchRuns).toHaveBeenCalledTimes(1);
    expect(failureRuns).toHaveBeenCalledTimes(1);
    expect(finallyRuns).toHaveBeenCalledTimes(1);
  });

  it('a job failing itself through fail() is recorded as a failure, not a success', async () => {
    const proc = createProcess();
    const batch = await proc.bus.batch([new SelfFailedRow()]).dispatch();

    await proc.worker.runOnce('test', 'default');

    const fresh = await proc.bus.findBatch(batch.id);
    expect(fresh!.failedJobs).toBe(1);
    expect(fresh!.failedJobIds).toHaveLength(1);
    expect(fresh!.cancelled()).toBe(true);
    expect(fresh!.pendingJobs).toBe(1);
  });

  it('duplicate records cannot go negative or re-fire completion callbacks', async () => {
    const proc = createProcess();
    const thenRuns = vi.fn();
    proc.bus.registerBatchCallback('then', thenRuns);

    const batch = await proc.bus
      .batch([new ImportRow(1)])
      .then('then')
      .dispatch();
    const repository = resolveBatchRepository(proc.app);

    const first = (await repository.find(batch.id))!;
    await first.recordSuccessfulJob('job-1');
    expect(first.pendingJobs).toBe(0);
    expect(thenRuns).toHaveBeenCalledTimes(1);

    // A second recorder for the same (already drained) batch: no negative
    // counts, no second completion.
    const second = (await repository.find(batch.id))!;
    await second.recordSuccessfulJob('job-1');
    await second.recordFailedJob('job-1', new Error('late'));

    const fresh = (await repository.find(batch.id))!;
    expect(fresh.pendingJobs).toBe(0);
    expect(fresh.failedJobs).toBe(0);
    expect(thenRuns).toHaveBeenCalledTimes(1);
  });

  it('concurrent workers complete the batch exactly once', async () => {
    const dispatcherProcess = createProcess();

    // Four worker processes over the same queue table and batch storage
    const workers = [0, 1, 2, 3].map(() =>
      createProcess({ store: dispatcherProcess.store, driver: dispatcherProcess.driver })
    );
    const thenRuns: string[] = [];
    for (const proc of workers) {
      proc.bus.registerBatchCallback('then', (batch) => thenRuns.push(batch.id));
    }

    const batch = await dispatcherProcess.bus
      .batch([new ImportRow(1)])
      .then('then')
      .dispatch();
    await batch.add([new ImportRow(2), new ImportRow(3), new ImportRow(4)]);

    await Promise.all(workers.map(async (proc) => proc.worker.runOnce('test', 'default')));

    const fresh = await dispatcherProcess.bus.findBatch(batch.id);
    expect(fresh!.pendingJobs).toBe(0);
    expect(fresh!.finished()).toBe(true);
    expect(thenRuns).toEqual([batch.id]);
  });

  it('Bus.findBatch reads persisted state and rejects unknown ids', async () => {
    const proc = createProcess();
    const batch = await proc.bus
      .batch([new ImportRow(1)])
      .name('lookup')
      .dispatch();

    const found = await proc.bus.findBatch(batch.id);
    expect(found!.name).toBe('lookup');
    expect(found!.totalJobs).toBe(1);

    expect(await proc.bus.findBatch('missing-batch')).toBeNull();
  });

  it('adding jobs extends the stored counts and refuses closed batches', async () => {
    const proc = createProcess();
    const batch = await proc.bus.batch([new ImportRow(1)]).dispatch();

    const extended = await batch.add([new ImportRow(2), new ImportRow(3)]);
    expect(extended.totalJobs).toBe(3);
    expect(extended.pendingJobs).toBe(3);
    expect(proc.driver.jobs).toHaveLength(3);
    expect(proc.driver.jobs.every((job) => proc.driver.payloadOf(job.id)!.batchId === batch.id)).toBe(true);

    // Drain the batch
    await proc.worker.runOnce('test', 'default');
    await proc.worker.runOnce('test', 'default');
    await proc.worker.runOnce('test', 'default');

    const finished = (await proc.bus.findBatch(batch.id))!;
    expect(finished.finished()).toBe(true);
    await expect(finished.add(new ImportRow(4))).rejects.toThrow(/finished batch/);

    const cancelledBatch = await proc.bus.batch([new ImportRow(5)]).dispatch();
    await cancelledBatch.cancel();
    await expect(cancelledBatch.add(new ImportRow(6))).rejects.toThrow(/cancelled batch/);
  });

  it('a batched job whose record vanished runs handleBatchNotFound', async () => {
    const proc = createProcess();
    const repository = resolveBatchRepository(proc.app);
    const batch = await proc.bus.batch([new MissingBatchRow()]).dispatch();

    await repository.delete(batch.id);
    await proc.worker.runOnce('test', 'default');

    expect(MissingBatchRow.notFoundCalls).toBe(1);
    expect(proc.driver.jobs).toHaveLength(0);
  });

  it('prune deletes finished batches and leaves running ones', async () => {
    const proc = createProcess();
    const repository = resolveBatchRepository(proc.app);

    const done = await proc.bus.batch([new ImportRow(1)]).dispatch();
    await proc.bus.batch([new ImportRow(2)]).dispatch();

    await done.recordSuccessfulJob('job-1');

    const deleted = await repository.prune(new Date(Date.now() + 60_000));
    expect(deleted).toBe(1);

    const remaining = await repository.get(10);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].pendingJobs).toBe(1);
  });

  it('keeps the historical Queue/Batching imports compatible', async () => {
    const compat = await import('@/Queue/Batching');
    const bus = await import('@/Bus');
    const compatBatch = (await import('@/Queue/Batching/Batch')).Batch;
    const compatPending = (await import('@/Queue/Batching/PendingBatch')).PendingBatch;

    expect(compat.Batch).toBe(bus.Batch);
    expect(compat.PendingBatch).toBe(bus.PendingBatch);
    expect(compatBatch).toBe(bus.Batch);
    expect(compatPending).toBe(bus.PendingBatch);
    expect(compat.BatchFactory).toBe(bus.BatchFactory);
    expect(compat.UpdatedBatchJobCounts).toBe(bus.UpdatedBatchJobCounts);
    expect(compat.BatchDispatched).toBe(bus.BatchDispatched);
  });

  it('a sync connection completes the batch inline, firing the dispatcher closures', async () => {
    const app = new Application('/test-sync-batch');
    const manager = new QueueManager({ default: 'sync', connections: { sync: { driver: 'sync' } } }, app);
    manager.registerDriver('sync', (config) => new SyncDriver(config, app));
    app.instance('queue', manager);
    const bus = new Dispatcher(app);

    const thenRuns: number[] = [];
    const finallyRuns: number[] = [];

    const batch = await bus
      .batch([new ImportRow(1), new ImportRow(2)])
      .then((b) => thenRuns.push(b.progress()))
      .finally(() => finallyRuns.push(1))
      .dispatch();

    // The sync driver executed both jobs during dispatch; the batch record
    // (in the same process's storage) reached completion through the worker-
    // equivalent recording path in SyncDriver.
    const fresh = (await bus.findBatch(batch.id))!;
    expect(fresh.pendingJobs).toBe(0);
    expect(fresh.finished()).toBe(true);
    expect(fresh.processedJobs).toBe(2);
    expect(thenRuns).toEqual([100]);
    expect(finallyRuns).toEqual([1]);
    expect(ImportRow.runs).toBe(2);
  });

  it('a sync failure records the failed job and cancels the strict batch', async () => {
    const app = new Application('/test-sync-batch-fail');
    const manager = new QueueManager({ default: 'sync', connections: { sync: { driver: 'sync' } } }, app);
    manager.registerDriver('sync', (config) => new SyncDriver(config, app));
    app.instance('queue', manager);
    const bus = new Dispatcher(app);
    const catchRuns: string[] = [];
    bus.registerBatchCallback('caught', () => catchRuns.push('catch'));

    await expect(bus.batch([new BrokenRow()]).catch('caught').dispatch()).rejects.toThrow('permanent');

    // Laravel: the sync failure surfaces from dispatch; the strict batch is
    // cancelled through the recordFailedJob path while its record still
    // exists, and a failed dispatch deletes the half-dispatched batch.
    const listed = await resolveBatchRepository(app).get(10);
    expect(listed).toHaveLength(0);
    expect(catchRuns).toEqual(['catch']);
  });
});
