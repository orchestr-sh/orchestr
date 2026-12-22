/**
 * dispatchAfterCommit tests (command bus)
 *
 * After-commit dispatch rides the transaction system's existing callbacks:
 * queueable jobs are only pushed once the outermost transaction commits,
 * synchronous commands only run at commit, and a rollback discards either.
 */

import { TestQueueDriver } from '@tests/Queue/support/TestQueueDriver';
import { describe, it, expect, beforeEach } from 'vitest';
import type { TransactionAwareConnection } from '@/Queue/Contracts/QueueDriver';
import { Dispatcher } from '@/Bus/Dispatcher';
import { Application } from '@/Foundation/Application';
import { Job } from '@/Queue/Job';
import { QueueManager } from '@/Queue/QueueManager';

/**
 * Minimal transaction system double: run-now when idle, queue when open,
 * drain on commit, discard on rollback (same contract as Database\Connection).
 */
class FakeTransactionConnection implements TransactionAwareConnection {
  public level = 0;
  public pending: Array<() => any> = [];

  getTransactionLevel(): number {
    return this.level;
  }

  async afterCommit(callback: () => any): Promise<void> {
    if (this.level === 0) {
      await callback();
      return;
    }

    this.pending.push(callback);
  }

  begin(): void {
    this.level += 1;
  }

  async commit(): Promise<void> {
    this.level = Math.max(0, this.level - 1);

    if (this.level === 0) {
      const callbacks = this.pending;
      this.pending = [];

      for (const callback of callbacks) {
        await callback();
      }
    }
  }

  rollback(): void {
    this.level = Math.max(0, this.level - 1);

    if (this.level === 0) {
      this.pending = [];
    }
  }
}

class ImportJob extends Job {
  public static ran = 0;

  async handle(): Promise<void> {
    ImportJob.ran += 1;
  }
}

class NotifyCommand {
  public ran = false;

  handle(): void {
    this.ran = true;
  }
}

describe('Bus dispatchAfterCommit', () => {
  let app: Application;
  let manager: QueueManager;
  let driver: TestQueueDriver;
  let connection: FakeTransactionConnection;
  let dispatcher: Dispatcher;

  beforeEach(() => {
    ImportJob.ran = 0;

    app = new Application('/test');
    connection = new FakeTransactionConnection();
    driver = new TestQueueDriver();
    driver.transactionConnection = connection;

    manager = new QueueManager(
      {
        default: 'test',
        connections: {
          test: { driver: 'test', queue: 'default' },
          deferred: { driver: 'test', queue: 'default', after_commit: true },
        },
      },
      app
    );
    manager.registerDriver('test', () => driver);
    app.instance('queue', manager);
    app.instance('db', { connection: () => connection });

    dispatcher = new Dispatcher(app);
  });

  it('queues a job only once the transaction commits', async () => {
    const job = new ImportJob();
    connection.begin();

    const id = await dispatcher.dispatchAfterCommit(job);

    expect(id).toBe(job.uuid);
    expect(driver.jobs).toHaveLength(0);

    await connection.commit();

    expect(driver.jobs).toHaveLength(1);
    expect(ImportJob.ran).toBe(0); // queued, not executed inline
  });

  it('discards a queued job when the transaction rolls back', async () => {
    connection.begin();

    await dispatcher.dispatchAfterCommit(new ImportJob());
    connection.rollback();

    expect(driver.jobs).toHaveLength(0);
  });

  it('defers a synchronous command to commit and runs it then', async () => {
    const command = new NotifyCommand();
    connection.begin();

    await dispatcher.dispatchAfterCommit(command);

    expect(command.ran).toBe(false);

    await connection.commit();

    expect(command.ran).toBe(true);
  });

  it('discards the synchronous command on rollback', async () => {
    const command = new NotifyCommand();
    connection.begin();

    await dispatcher.dispatchAfterCommit(command);
    connection.rollback();

    expect(command.ran).toBe(false);
  });

  it('dispatches immediately when no transaction is open', async () => {
    const command = new NotifyCommand();

    await dispatcher.dispatchAfterCommit(command);

    expect(command.ran).toBe(true);

    const job = new ImportJob();
    await dispatcher.dispatchAfterCommit(job);
    expect(driver.jobs).toHaveLength(1);
  });

  it('dispatches immediately when no transaction system is registered', async () => {
    const bareApp = new Application('/test');
    bareApp.instance('queue', manager);
    const bareDispatcher = new Dispatcher(bareApp);
    const command = new NotifyCommand();

    await bareDispatcher.dispatchAfterCommit(command);

    expect(command.ran).toBe(true);
  });

  it('routes after-commit dispatch through bus middleware', async () => {
    const trace: string[] = [];
    dispatcher.pipeThrough([
      async (command: any, next: any) => {
        trace.push(`pipe:${command.constructor.name}`);
        return next(command);
      },
    ]);

    const command = new NotifyCommand();
    await dispatcher.dispatchAfterCommit(command);

    expect(trace).toEqual(['pipe:NotifyCommand']);
    expect(command.ran).toBe(true);
  });
});
