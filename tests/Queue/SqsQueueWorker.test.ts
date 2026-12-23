/**
 * SqsQueue worker integration
 *
 * Proves the acceptance criteria that involve the whole pipeline: a job
 * dispatched through the QueueManager lands on (fake) SQS, a worker pops it
 * with its payload intact and an incremented attempt count, successful jobs
 * are deleted, released/retried jobs become visible again after their
 * delay, and class routing / batch / unique metadata survive the driver
 * without any driver-specific special cases.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FailedJobProvider } from '@/Queue/Failed/FailedJobProvider';
import { Application } from '@/Foundation/Application';
import { SqsQueue } from '@/Queue/Drivers/SqsQueue';
import { Job } from '@/Queue/Job';
import { JobPayload } from '@/Queue/JobPayload';
import { QueueManager } from '@/Queue/QueueManager';
import { QueueRoutes } from '@/Queue/QueueRoutes';
import { Worker } from '@/Queue/Workers/Worker';
import { FakeSqsClient } from './support/FakeSqsClient';

const PREFIX = 'https://sqs.us-east-1.amazonaws.com/123456789012';

class SuccessJob extends Job {
  static lastAttempts: number | null = null;
  static lastValue: unknown = null;

  public value: number;

  constructor(value: number = 1) {
    super();
    this.value = value;
  }

  async handle(): Promise<void> {
    SuccessJob.lastAttempts = this.attempts;
    SuccessJob.lastValue = this.value;
  }
}

class ReleasingJob extends Job {
  // The worker restores a fresh instance from the payload on every run, so
  // counters live on the class like the other worker suites do.
  static runs = 0;

  async handle(): Promise<void> {
    ReleasingJob.runs += 1;
    this.release(20);
  }
}

class FailingJob extends Job {
  static runs = 0;
  static failedCalls = 0;

  public tries = 2;

  async handle(): Promise<void> {
    FailingJob.runs += 1;
    throw new Error('boom');
  }

  async failed(): Promise<void> {
    FailingJob.failedCalls += 1;
  }
}

class RoutedJob extends Job {
  async handle(): Promise<void> {}
}

let client: FakeSqsClient;
let driver: SqsQueue;
let manager: QueueManager;
let worker: Worker;
let app: Application;
let failer: FailedJobProvider & { log: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));

  client = new FakeSqsClient();
  driver = new SqsQueue({ driver: 'sqs', queue: 'default', prefix: PREFIX, visibility_timeout: 90 }, client);

  manager = new QueueManager({
    default: 'sqs',
    connections: { sqs: { driver: 'sqs', queue: 'default', prefix: PREFIX, visibility_timeout: 90 } },
  });
  manager.registerDriver('sqs', () => driver);
  manager.registerJob(SuccessJob.name, SuccessJob);
  manager.registerJob(ReleasingJob.name, ReleasingJob);
  manager.registerJob(FailingJob.name, FailingJob);
  manager.registerJob(RoutedJob.name, RoutedJob);

  app = new Application('/test');
  failer = {
    log: vi.fn(async () => 'failed-1'),
    all: vi.fn(async () => []),
    find: vi.fn(async () => null),
    forget: vi.fn(async () => true),
    flush: vi.fn(async () => undefined),
    count: vi.fn(async () => 0),
  };
  app.instance('queue.failer', failer);
  worker = new Worker(manager, app);
});

afterEach(() => {
  vi.useRealTimers();
  QueueRoutes.flush();
});

describe('SqsQueue + Worker integration', () => {
  it('processes a dispatched job with its payload intact and attempts incremented, then deletes it', async () => {
    SuccessJob.lastAttempts = null;
    SuccessJob.lastValue = null;

    await manager.dispatch(new SuccessJob(42));
    expect(client.messagesFor(`${PREFIX}/default`)).toHaveLength(1);

    await expect(worker.runOnce('sqs', 'default')).resolves.toBe(true);

    expect(SuccessJob.lastValue).toBe(42);
    expect(SuccessJob.lastAttempts).toBe(1); // ApproximateReceiveCount surfaced by pop()
    expect(client.requests.deleteMessage).toHaveLength(1);
    expect(await manager.connection('sqs').size()).toBe(0);
  });

  it('keeps released jobs hidden until their delay passes, then re-delivers with the next attempt', async () => {
    ReleasingJob.runs = 0;
    const job = new ReleasingJob();
    await manager.push(job);

    await worker.runOnce('sqs', 'default');
    expect(ReleasingJob.runs).toBe(1);
    expect(client.requests.changeMessageVisibility[0]).toMatchObject({
      QueueUrl: `${PREFIX}/default`,
      VisibilityTimeout: 20,
    });

    // Still hidden: the release delay has not elapsed
    expect(await worker.runOnce('sqs', 'default')).toBe(false);

    vi.advanceTimersByTime(21_000);
    expect(await worker.runOnce('sqs', 'default')).toBe(true);
    expect(ReleasingJob.runs).toBe(2);

    // The popped id round-trips back to the same payload uuid each time
    const stored = client.messagesFor(`${PREFIX}/default`);
    expect(stored).toHaveLength(1);
    expect(JobPayload.deserialize(stored[0].Body).uuid).toBe(job.uuid);
  });

  it('retries a failing job via release, then fails it permanently with the original payload recorded', async () => {
    FailingJob.runs = 0;
    FailingJob.failedCalls = 0;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const job = new FailingJob();
    await manager.push(job);

    // First attempt fails: released for retry (tries=2, default backoff 0)
    await worker.runOnce('sqs', 'default');
    expect(FailingJob.runs).toBe(1);
    expect(client.requests.changeMessageVisibility).toHaveLength(1);

    // Second attempt fails for the last time: deleted and logged as failed
    await worker.runOnce('sqs', 'default');
    expect(FailingJob.runs).toBe(2);
    expect(FailingJob.failedCalls).toBe(1);
    expect(client.requests.deleteMessage).toHaveLength(1);
    expect(await manager.connection('sqs').size()).toBe(0);

    const [connectionName, queue, rawPayload] = failer.log.mock.calls[0];
    expect(connectionName).toBe('sqs');
    expect(queue).toBe(`${PREFIX}/default`);
    expect(JobPayload.deserialize(rawPayload).uuid).toBe(job.uuid);

    consoleError.mockRestore();
  });

  it('honours class routing through the driver without driver-specific special cases', async () => {
    manager.route(RoutedJob, { connection: 'sqs', queue: 'reports' });

    await manager.dispatch(new RoutedJob());

    expect(client.messagesFor(`${PREFIX}/reports`)).toHaveLength(1);
    // The route snapshot rode into the payload unchanged
    const stored = client.messagesFor(`${PREFIX}/reports`)[0];
    expect(JobPayload.deserialize(stored.Body).route).toEqual({
      connection: 'sqs',
      queue: `${PREFIX}/reports`,
    });

    expect(await worker.runOnce('sqs', 'reports')).toBe(true);
    expect(await manager.connection('sqs').size('reports')).toBe(0);
  });

  it('preserves batch and unique metadata end-to-end through SQS', async () => {
    const job = new SuccessJob(3);
    (job as any)._batchId = 'batch-77';
    (job as any)._lockKey = 'lock-77';
    (job as any)._lockOwner = 'owner-77';

    await manager.push(job);

    const popped = await driver.pop();
    const payload = JobPayload.deserialize(popped!.payload);
    expect(payload.batchId).toBe('batch-77');
    expect(payload.lockKey).toBe('lock-77');
    expect(payload.lockOwner).toBe('owner-77');
  });

  it('deletes poison bodies the worker cannot deserialize, ending the redelivery loop', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await driver.pushRaw('this is not a job payload');

    await expect(worker.runOnce('sqs', 'default')).resolves.toBe(true);

    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('Invalid job payload'));
    expect(client.requests.deleteMessage).toHaveLength(1);
    expect(await manager.connection('sqs').size()).toBe(0);

    consoleError.mockRestore();
  });
});
