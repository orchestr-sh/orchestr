/**
 * Bus.fake() tests
 *
 * Verifies the faked command bus records dispatches on every channel (queued,
 * sync, after-response, after-commit) without running handlers or pushing
 * jobs, that chains/batches record their membership without touching the
 * queue or the database, that the Laravel-style assertions (including the
 * Laravel 13 assertBatchedJob) behave for class/name/predicate matchers and
 * negative checks, and that restoring the fake leaves no state behind.
 */

import { TestQueueDriver } from '@tests/Queue/support/TestQueueDriver';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Dispatcher } from '@/Bus/Dispatcher';
import { DeferredCallbackRegistry } from '@/Concurrency/DeferredCallbackRegistry';
import { Bus } from '@/Facades/Bus';
import { Queue } from '@/Facades/Queue';
import { Application } from '@/Foundation/Application';
import { Batch } from '@/Queue/Batching/Batch';
import { Job } from '@/Queue/Job';
import { QueueManager } from '@/Queue/QueueManager';
import { Facade } from '@/Support/Facade';
import { BusFake } from '@/Support/Testing/Fakes/BusFake';
import { PendingBatchFake } from '@/Support/Testing/Fakes/PendingBatchFake';
import { PendingChainFake } from '@/Support/Testing/Fakes/PendingChainFake';
import { QueueFake } from '@/Support/Testing/Fakes/QueueFake';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A plain self-handled synchronous command; records whether its handler ran */
class SendReport {
  public static ran = 0;

  constructor(public reportId: number = 1) {}

  handle(): string {
    SendReport.ran += 1;
    return `sent:${this.reportId}`;
  }
}

class ExportReport extends Job {
  public static handled = 0;

  constructor(public reportId: number = 1) {
    super();
  }

  async handle(): Promise<void> {
    ExportReport.handled += 1;
  }
}

class OptimizeReport extends Job {
  constructor(public reportId: number = 1) {
    super();
  }

  async handle(): Promise<void> {}
}

class ReleaseReport extends Job {
  async handle(): Promise<void> {}
}

class ArchiveReport extends Job {
  async handle(): Promise<void> {}
}

/** Queueable only via the `queued = true` marker (not a Job subclass) */
class MarkedQueuedCommand {
  public static ran = 0;

  public readonly queued = true;

  handle(): void {
    MarkedQueuedCommand.ran += 1;
  }
}

// ---------------------------------------------------------------------------

describe('BusFake', () => {
  let app: Application;
  let driver: TestQueueDriver;
  let manager: QueueManager;
  let fake: BusFake;

  beforeEach(() => {
    SendReport.ran = 0;
    ExportReport.handled = 0;
    MarkedQueuedCommand.ran = 0;

    app = new Application('/test');
    Facade.setFacadeApplication(app);
    driver = new TestQueueDriver();
    manager = new QueueManager({ default: 'test', connections: { test: { driver: 'test', queue: 'default' } } }, app);
    manager.registerDriver('test', () => driver);
    app.instance('queue', manager);

    fake = Bus.fake();
  });

  afterEach(() => {
    Facade.clearResolvedInstances();
    Facade.setFacadeApplication(undefined as any);
  });

  /** Let any accidentally scheduled after-response work run before asserting */
  async function letTicksPass(ticks = 2): Promise<void> {
    for (let i = 0; i < ticks; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  // ==================== Installation ====================

  it('binds the fake on the bus service and wraps the real dispatcher', () => {
    expect(fake).toBeInstanceOf(BusFake);
    expect(app.make('bus')).toBe(fake);
    expect(fake.dispatcher).toBeInstanceOf(Dispatcher);
    expect(Bus.isFaked()).toBe(true);

    // the queue service is a separate binding: faking the bus does not touch it
    expect(app.make('queue')).toBe(manager);
  });

  it('throws a helpful error when asserting without a fake', () => {
    Bus.restoreFake();

    expect(Bus.isFaked()).toBe(false);
    expect(() => Bus.assertDispatched(ExportReport)).toThrow(/Bus facade is not faked/);
  });

  it('never nests a fake around a previous fake', () => {
    const second = Bus.fake();

    expect(second.dispatcher).toBeInstanceOf(Dispatcher);
    expect(second.dispatcher).toBe(fake.dispatcher);

    Bus.restoreFake();
    expect(Bus.isFaked()).toBe(false);
    expect(app.make('bus')).toBeInstanceOf(Dispatcher);
  });

  // ==================== Queued channel ====================

  it('records queueable dispatch() without running handlers or pushing jobs', async () => {
    const job = new ExportReport(4);

    const id = await Bus.dispatch(job);

    expect(id).toBe(job.uuid);
    fake.assertDispatched(ExportReport);
    fake.assertDispatchedToQueue(ExportReport);
    expect(ExportReport.handled).toBe(0);
    expect(driver.jobs).toHaveLength(0);

    // recorded payload keeps the command instance with its properties
    const record = fake.dispatched(ExportReport)[0];
    expect(record.command).toBe(job);
    expect(record.name).toBe('ExportReport');
    expect(record.channel).toBe('queued');
    expect(record.queued).toBe(true);
  });

  it('records dispatchToQueue() on the queued channel', async () => {
    const job = new OptimizeReport(2);

    const id = await Bus.dispatchToQueue(job);

    expect(id).toBe(job.uuid);
    fake.assertDispatchedToQueue(OptimizeReport, (command) => command.reportId === 2);
    expect(driver.jobs).toHaveLength(0);
  });

  it('records plain dispatch() commands as not queued', async () => {
    await Bus.dispatch(new SendReport(1));

    fake.assertDispatched(SendReport);
    fake.assertDispatchedSync(SendReport);
    expect(() => fake.assertDispatchedToQueue(SendReport)).toThrow(/was not dispatched to the queue/);
    fake.assertNotDispatchedToQueue(SendReport);
    expect(SendReport.ran).toBe(0);
  });

  it('marks the queued routing decision for `queued = true` commands', async () => {
    await Bus.dispatch(new MarkedQueuedCommand());

    fake.assertDispatchedToQueue(MarkedQueuedCommand);
    expect(MarkedQueuedCommand.ran).toBe(0);
    expect(driver.jobs).toHaveLength(0);
  });

  it('honours a callback predicate against the recorded payload', async () => {
    await Bus.dispatch(new ExportReport(7));

    fake.assertDispatched(ExportReport, (command) => command.reportId === 7);

    expect(() => fake.assertDispatched(ExportReport, (command) => command.reportId === 99)).toThrow(
      /none matched|was not dispatched/i
    );
  });

  // ==================== Sync channel ====================

  it('records dispatchSync()/dispatchNow() on the sync channel only', async () => {
    await Bus.dispatchSync(new SendReport(1));
    await Bus.dispatchNow(new ExportReport(2));

    fake.assertDispatchedSync(SendReport);
    fake.assertDispatchedSync(ExportReport);
    fake.assertDispatched(ExportReport);

    expect(() => fake.assertDispatchedToQueue(ExportReport)).toThrow(/was not dispatched to the queue/);
    expect(() => fake.assertDispatchedSync(ArchiveReport)).toThrow(/was not dispatched synchronously/);
    expect(() => fake.assertNotDispatchedSync(SendReport)).toThrow(/dispatched synchronously 1 time\(s\)/);
    fake.assertNotDispatchedAfterResponse(SendReport);

    expect(SendReport.ran).toBe(0);
    expect(ExportReport.handled).toBe(0);
    expect(driver.jobs).toHaveLength(0);
  });

  it('records mapped handlers without resolving or running them', async () => {
    let resolved = false;
    class ArchiveThreadHandler {
      handle(): void {
        resolved = true;
      }
    }
    class ArchiveThread {
      constructor(public id = 1) {}
    }
    Bus.map([[ArchiveThread, ArchiveThreadHandler]]);

    await Bus.dispatch(new ArchiveThread(3));

    fake.assertDispatched(ArchiveThread);
    expect(resolved).toBe(false);
  });

  // ==================== After-response channel ====================

  it('records dispatchAfterResponse() without registering deferred work', async () => {
    const registry = new DeferredCallbackRegistry();
    app.instance('concurrency.deferred', registry);

    Bus.dispatchAfterResponse(new SendReport(5));

    fake.assertDispatchedAfterResponse(SendReport);
    fake.assertDispatched(SendReport);
    expect(() => fake.assertDispatchedSync(SendReport)).toThrow(/not dispatched synchronously/);
    expect(() => fake.assertNotDispatched(SendReport)).toThrow(
      /The unexpected \[SendReport\] command was dispatched 1 time\(s\)/
    );

    await letTicksPass();

    expect(SendReport.ran).toBe(0);
    expect(driver.jobs).toHaveLength(0);
    // nothing landed in the real after-response seam either
    expect((registry as any).global).toHaveLength(0);
  });

  it('assertNotDispatchedAfterResponse passes when another channel dispatched it', async () => {
    await Bus.dispatch(new ExportReport(1));

    fake.assertNotDispatchedAfterResponse(ExportReport);
  });

  // ==================== After-commit channel ====================

  it('records dispatchAfterCommit() and stamps the marker for queueables', async () => {
    const job = new ExportReport(9);

    await Bus.dispatchAfterCommit(job);

    expect(job.afterCommit).toBe(true);
    fake.assertDispatchedAfterCommit(ExportReport);
    fake.assertDispatched(ExportReport);
    expect(() => fake.assertNotDispatched(ExportReport)).toThrow(/unexpected \[ExportReport\] command was dispatched/);
    expect(() => fake.assertNotDispatchedAfterCommit(ExportReport)).toThrow(/dispatched after commit 1 time\(s\)/);

    expect(driver.jobs).toHaveLength(0);
    expect(ExportReport.handled).toBe(0);
  });

  it('records plain after-commit commands without the queue marker', async () => {
    await Bus.dispatchAfterCommit(new SendReport(2));

    fake.assertDispatchedAfterCommit(SendReport, (command) => command.reportId === 2);
    expect(() => fake.assertDispatchedToQueue(SendReport)).toThrow(/not dispatched to the queue/);
    expect(SendReport.ran).toBe(0);
  });

  it('never consults the database for after-commit dispatch', async () => {
    expect(app.bound('db')).toBe(false);

    await Bus.dispatchAfterCommit(new ArchiveReport());

    fake.assertDispatchedAfterCommit(ArchiveReport);
  });

  // ==================== Times, negatives, nothing ====================

  it('counts dispatches across all channels in assertDispatchedTimes', async () => {
    await Bus.dispatch(new ExportReport(1));
    await Bus.dispatch(new ExportReport(2));
    await Bus.dispatchSync(new ExportReport(3));
    Bus.dispatchAfterResponse(new ExportReport(4));

    fake.assertDispatchedTimes(ExportReport, 4);
    expect(() => fake.assertDispatchedTimes(ExportReport, 2)).toThrow(/dispatched 4 time\(s\) instead of 2/);
  });

  it('records multiple commands independently', async () => {
    await Bus.dispatch(new ExportReport(1));
    await Bus.dispatchSync(new SendReport(2));
    await Bus.dispatchAfterCommit(new ArchiveReport());

    fake.assertDispatched(ExportReport);
    fake.assertDispatched(SendReport);
    fake.assertDispatched('ArchiveReport');
    fake.assertNotDispatched(OptimizeReport);

    expect(fake.dispatched()).toHaveLength(3);
  });

  it('assertNotDispatched filters by callback', async () => {
    await Bus.dispatch(new ExportReport(1));

    fake.assertNotDispatched(ExportReport, (command) => command.reportId === 2);
    expect(() => fake.assertNotDispatched(ExportReport, (command) => command.reportId === 1)).toThrow(
      /unexpected \[ExportReport\]/
    );
  });

  it('assertNothingDispatched passes on an empty fake and lists offenders otherwise', async () => {
    fake.assertNothingDispatched();
    fake.assertNothingBatched();
    fake.assertNothingPlaced();

    await Bus.dispatch(new ExportReport(1));

    expect(() => fake.assertNothingDispatched()).toThrow(/ExportReport \(queued\)/);
    expect(() => fake.assertNothingPlaced()).toThrow(/ExportReport/);
  });

  it('summarises recorded dispatches in the mismatch message', async () => {
    await Bus.dispatchSync(new SendReport(1));

    expect(() => fake.assertDispatched(OptimizeReport)).toThrow(
      /was not dispatched.*Dispatched commands: SendReport \(sync\)/s
    );
  });

  // ==================== Chains ====================

  it('records an ordered chain without pushing the head', async () => {
    const chain = Bus.chain([new ExportReport(1), new OptimizeReport(1), new ReleaseReport()]);
    expect(chain).toBeInstanceOf(PendingChainFake);

    const id = await chain
      .onQueue('processing')
      .delay(60)
      .catch(() => undefined)
      .dispatch();

    expect(id).toBeTypeOf('string');
    fake.assertChained([ExportReport, OptimizeReport, ReleaseReport]);
    fake.assertDispatchedToQueue(ExportReport);

    // only the head is dispatched - the rest run as predecessors finish
    fake.assertNotDispatched(OptimizeReport);
    fake.assertNotDispatched(ReleaseReport);

    // chain configuration survives for assertions
    const head = fake.dispatched(ExportReport)[0].command;
    expect(head.queue).toBe('processing');
    expect(head.delay).toBe(60);
    expect((head as any)._chainJobs.map((entry: any) => entry.class)).toEqual(['OptimizeReport', 'ReleaseReport']);

    expect(driver.jobs).toHaveLength(0);
  });

  it('matches chain entries by name, predicate and exact order', async () => {
    await Bus.chain([new ExportReport(1), new OptimizeReport(2), new ReleaseReport()]).dispatch();

    fake.assertChained(['ExportReport', (job: any) => job.reportId === 2, ReleaseReport]);

    // wrong order must not match
    expect(() => fake.assertChained([ExportReport, ReleaseReport, OptimizeReport])).toThrow(
      /The expected chain was not dispatched/
    );
    // missing tail job
    expect(() => fake.assertChained([ExportReport, OptimizeReport])).toThrow(/The expected chain was not dispatched/);
    // unknown head
    expect(() => fake.assertChained([ArchiveReport, OptimizeReport])).toThrow(
      /ArchiveReport\] command was not dispatched/
    );
    expect(() => fake.assertChained([])).toThrow(/at least the head/);
  });

  it('reports recorded chains when the expectation fails', async () => {
    await Bus.chain([new ExportReport(1), new OptimizeReport(1)]).dispatch();
    await Bus.dispatch(new ReleaseReport());

    expect(() => fake.assertChained([ExportReport, ReleaseReport])).toThrow(
      /Chained commands: ExportReport -> \[OptimizeReport\]/
    );
  });

  it('rejects an empty chain like the real builder', async () => {
    await expect(Bus.chain([]).dispatch()).rejects.toThrow(/Cannot dispatch an empty chain/);
  });

  // ==================== Batches ====================

  it('records batched jobs with their fluent options, without persisting', async () => {
    const thenRuns: unknown[] = [];
    const pending = Bus.batch([new ExportReport(1), new ExportReport(2)]);
    expect(pending).toBeInstanceOf(PendingBatchFake);

    const batch = await pending
      .name('exports')
      .onQueue('imports')
      .allowFailures()
      .then((b) => void thenRuns.push(b))
      .dispatch();

    expect(batch).toBeInstanceOf(Batch);
    expect(batch.totalJobs).toBe(2);
    expect(batch.name).toBe('exports');

    fake.assertBatched([ExportReport, ExportReport]);
    fake.assertBatched((b) => b.recordedName() === 'exports' && b.allowsFailures());
    fake.assertBatchedJob(ExportReport);
    fake.assertBatchedJob(ExportReport, 2);
    fake.assertBatchedJob(ExportReport, (job: any) => job.reportId === 2);
    fake.assertBatchCount(1);
    expect(fake.dispatchedBatches()).toHaveLength(1);
    expect(fake.findBatch(batch.id)).toBe(batch);

    // fluent options preserved on the recorded pending batch
    const recorded = fake.dispatchedBatches()[0];
    expect(recorded.recordedOptions().allowFailures).toBe(true);
    expect(recorded.recordedOptions().thenCallbacks).toHaveLength(1);

    // jobs are stamped and routed, but never pushed
    const jobs = recorded.recordedJobs();
    expect(jobs.map((job) => (job as any)._batchId)).toEqual([batch.id, batch.id]);
    expect(jobs.map((job) => job.queue)).toEqual(['imports', 'imports']);
    expect(driver.jobs).toHaveLength(0);
    expect(thenRuns).toHaveLength(0);
  });

  it('assertBatched fails with a batch summary for the wrong job list', async () => {
    await Bus.batch([new ExportReport(1), new ReleaseReport()]).dispatch();

    expect(() => fake.assertBatched([ExportReport])).toThrow(/The expected batch .* was not dispatched/);
    expect(() => fake.assertBatched([ExportReport, ExportReport])).toThrow(
      /Batches: #1 \[unnamed\]: ExportReport, ReleaseReport/
    );
  });

  it('assertBatchedJob counts and negatives behave', async () => {
    await Bus.batch([new ExportReport(1), new ExportReport(2)]).dispatch();

    fake.assertNotDispatched(ExportReport); // batched jobs are not dispatches
    expect(() => fake.assertBatchedJob(ArchiveReport)).toThrow(/ArchiveReport\] job was not batched/);
    expect(() => fake.assertBatchedJob(ExportReport, 3)).toThrow(/batched 2 time\(s\) instead of 3/);
    expect(() => fake.assertBatchedJob(ExportReport, (job: any) => job.reportId === 3)).toThrow(
      /ExportReport\] job was not batched/
    );

    expect(() => fake.assertNothingBatched()).toThrow(/ExportReport[\s\S]*ExportReport/);
    expect(() => fake.assertNothingPlaced()).toThrow(/batched jobs were dispatched unexpectedly/);
  });

  it('assertBatchCount flags extra batches', async () => {
    await Bus.batch([new ExportReport(1)]).dispatch();
    await Bus.batch([new ReleaseReport()]).dispatch();

    fake.assertBatchCount(2);
    expect(() => fake.assertBatchCount(1)).toThrow(/Only \[2\] batches were dispatched instead of \[1\]/);
  });

  // ==================== Conditional faking ====================

  it('Bus.fake([only]) passes excluded commands to the real dispatcher', async () => {
    const selective = Bus.fake([ExportReport]);

    await selective.dispatch(new ExportReport(1));
    await selective.dispatch(new ArchiveReport());
    await selective.dispatchSync(new SendReport(2));

    selective.assertDispatched(ExportReport);
    selective.assertNotDispatched(ArchiveReport);
    selective.assertNotDispatched(SendReport);

    // the non-faked job actually pushed and the sync command actually ran
    expect(driver.jobs).toHaveLength(1);
    expect(SendReport.ran).toBe(1);
  });

  it('Bus.fakeExcept([those]) leaves the listed commands real', async () => {
    const excepted = Bus.fakeExcept([SendReport]);

    await excepted.dispatchSync(new SendReport(1));
    await excepted.dispatch(new ExportReport(2));

    excepted.assertNotDispatched(SendReport);
    excepted.assertDispatched(ExportReport);
    expect(SendReport.ran).toBe(1);
    expect(driver.jobs).toHaveLength(0);
  });

  it('except() adds pass-through commands at runtime', async () => {
    fake.except([SendReport]);

    await fake.dispatchSync(new SendReport(1));

    fake.assertNotDispatched(SendReport);
    expect(SendReport.ran).toBe(1);
  });

  // ==================== Reset and restore ====================

  it('reset clears recordings but keeps the fake installed', async () => {
    await Bus.dispatch(new ExportReport(1));
    await Bus.batch([new ArchiveReport()]).dispatch();

    fake.reset();

    fake.assertNothingDispatched();
    fake.assertNothingBatched();
    expect(fake.dispatchedBatches()).toHaveLength(0);
    expect(Bus.isFaked()).toBe(true);
    expect(app.make('bus')).toBe(fake);
  });

  it('restoring puts the real dispatcher back and leaves no state', async () => {
    await Bus.dispatch(new ExportReport(1));

    Bus.restoreFake();

    expect(Bus.isFaked()).toBe(false);
    expect(app.make('bus')).toBeInstanceOf(Dispatcher);

    // dispatches are real again: handler runs, jobs push
    await Bus.dispatch(new SendReport(2));
    await Bus.dispatch(new ArchiveReport());

    expect(SendReport.ran).toBe(1);
    expect(driver.jobs).toHaveLength(1);
  });

  it('fake.restore() works from the fake itself', async () => {
    fake.restore();

    expect(app.make('bus')).toBeInstanceOf(Dispatcher);
    expect(Bus.isFaked()).toBe(false);
  });

  it('fakeFor restores the real dispatcher after the callback', async () => {
    const [result, scoped] = await Bus.fakeFor(async (bus) => {
      await bus.dispatch(new ExportReport(1));
      bus.assertDispatched(ExportReport);

      return 'done';
    });

    expect(result).toBe('done');
    scoped.assertDispatchedTimes(ExportReport, 1);
    expect(Bus.isFaked()).toBe(false);
    expect(app.make('bus')).toBeInstanceOf(Dispatcher);
  });

  it('fakeFor restores even when the callback throws', async () => {
    await expect(
      Bus.fakeFor(() => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(Bus.isFaked()).toBe(false);
  });

  it('fakeFor fakes dispatches made inside the callback via the facade', async () => {
    await Bus.fakeFor(async () => {
      await Bus.dispatch(new SendReport(1));
    });

    expect(SendReport.ran).toBe(0);
    expect(driver.jobs).toHaveLength(0);
  });

  // ==================== Queue.fake() independence ====================

  it('does not disturb an active Queue.fake() and records channels apart', async () => {
    const queueFake: QueueFake = Queue.fake();

    await Bus.dispatch(new ExportReport(1));
    await Queue.push(new ArchiveReport());

    // the bus fake records only bus dispatches; the queue fake only pushes
    expect(fake.dispatched()).toHaveLength(1);
    fake.assertDispatched(ExportReport);
    fake.assertNotDispatched(ArchiveReport);

    queueFake.assertPushed(ArchiveReport);
    queueFake.assertNotPushed(ExportReport);

    expect(app.make('queue')).toBe(queueFake);
    expect(app.make('bus')).toBe(fake);
  });

  it('leaves a previously installed Queue.fake() binding untouched', () => {
    const queueFake = Queue.fake();

    Bus.fake();

    expect(app.make('queue')).toBe(queueFake);
  });

  // ==================== Facade assertion delegates ====================

  it('exposes the assertion suite through the facade after Bus.fake()', async () => {
    await Bus.dispatch(new ExportReport(1));
    await Bus.dispatchSync(new SendReport(2));
    Bus.dispatchAfterResponse(new OptimizeReport());
    await Bus.dispatchAfterCommit(new ArchiveReport());
    await Bus.chain([new ExportReport(3), new ReleaseReport()]).dispatch();
    await Bus.batch([new ReleaseReport()]).name('cleanup').dispatch();

    Bus.assertDispatched(ExportReport);
    Bus.assertDispatchedTimes(ExportReport, 2);
    Bus.assertDispatchedSync(SendReport);
    Bus.assertDispatchedToQueue(ExportReport);
    Bus.assertDispatchedAfterResponse(OptimizeReport);
    Bus.assertDispatchedAfterCommit(ArchiveReport);
    Bus.assertNotDispatched(MarkedQueuedCommand);
    Bus.assertChained([ExportReport, ReleaseReport]);
    Bus.assertBatched([ReleaseReport]);
    Bus.assertBatchedJob(ReleaseReport);
    Bus.assertBatchCount(1);
    expect(() => Bus.assertNothingDispatched()).toThrow(/dispatched unexpectedly/);

    expect(driver.jobs).toHaveLength(0);
    expect(ExportReport.handled).toBe(0);
  });

  it('supports string and predicate matchers through the facade', async () => {
    await Bus.dispatch(new ExportReport(7));

    Bus.assertDispatched('ExportReport');
    Bus.assertDispatched((command: any) => command.reportId === 7);

    expect(() => Bus.assertDispatched((command: any) => command.reportId === 8)).toThrow(/<predicate>/);
  });
});
