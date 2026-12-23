/**
 * SqsQueue driver tests
 *
 * Exercises the QueueDriver contract (push/pop/release/delete/delayed/
 * clear/size) plus the SQS-specific behaviour (queue URL resolution,
 * visibility timeouts, service-limit validation, FIFO metadata, provider
 * error mapping, payload envelope preservation) against an in-memory SQS
 * double, so neither the optional AWS SDK nor a live queue is required.
 * Live-service coverage lives in SqsQueueRealServer.test.ts (opt-in).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { QueueDriver } from '@/Queue/Contracts/QueueDriver';
import { Application } from '@/Foundation/Application';
import { SqsQueue, createSqsClient } from '@/Queue/Drivers/SqsQueue';
import { QueueCredentialsException } from '@/Queue/Exceptions/QueueCredentialsException';
import { QueueDoesNotExistException } from '@/Queue/Exceptions/QueueDoesNotExistException';
import { QueueThrottledException } from '@/Queue/Exceptions/QueueThrottledException';
import { SqsLimitExceededException } from '@/Queue/Exceptions/SqsLimitExceededException';
import { SqsQueueException } from '@/Queue/Exceptions/SqsQueueException';
import { Job } from '@/Queue/Job';
import { JobPayload } from '@/Queue/JobPayload';
import { QueueManager } from '@/Queue/QueueManager';
import { QueueServiceProvider } from '@/Queue/QueueServiceProvider';
import { FakeSqsClient, awsSqsError } from './support/FakeSqsClient';

class SqsJob extends Job {
  public handled = false;
  public payloadValue: number;

  constructor(value: number = 1) {
    super();
    this.payloadValue = value;
  }

  async handle(): Promise<void> {
    this.handled = true;
  }
}

const PREFIX = 'https://sqs.us-east-1.amazonaws.com/123456789012';

let client: FakeSqsClient;
let driver: SqsQueue;

function createDriver(overrides: Record<string, any> = {}): SqsQueue {
  return new SqsQueue(
    {
      driver: 'sqs',
      queue: 'default',
      prefix: PREFIX,
      ...overrides,
    },
    client
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
  client = new FakeSqsClient();
  driver = createDriver();
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * The QueueDriver contract behaviours every driver must satisfy, adapted to
 * SQS where the service itself constrains the shape: a queue argument
 * resolves to a queue URL, and only reserved (popped) messages can be
 * deleted - un-popped SQS messages have no receipt handle to delete by,
 * the same limitation Laravel's SqsJob wrapper works within.
 */
function runQueueDriverContract(name: string, make: () => QueueDriver): void {
  describe(`${name}: QueueDriver contract`, () => {
    let queue: QueueDriver;

    beforeEach(() => {
      queue = make();
    });

    it('push() queues a job that pop() returns in FIFO order with a readable payload', async () => {
      const first = new SqsJob(1);
      const second = new SqsJob(2);

      const idOne = await queue.push(first);
      const idTwo = await queue.push(second);

      expect(idOne).toBe(first.uuid);
      expect(idTwo).toBe(second.uuid);

      const poppedOne = await queue.pop();
      expect(poppedOne).not.toBeNull();
      expect(poppedOne!.id).toBe(idOne);
      expect(poppedOne!.attempts).toBe(1);
      expect(poppedOne!.reservedAt).not.toBeNull();
      expect(JobPayload.deserialize(poppedOne!.payload).data.payloadValue).toBe(1);

      const poppedTwo = await queue.pop();
      expect(poppedTwo!.id).toBe(idTwo);

      expect(await queue.pop()).toBeNull();
    });

    it('pop() reserves a job so concurrent workers never share it', async () => {
      await queue.push(new SqsJob());

      const popped = await queue.pop();
      expect(popped).not.toBeNull();

      // The visibility timeout keeps the same job from a second worker
      expect(await queue.pop()).toBeNull();
    });

    it('release() puts a reserved job back onto the queue', async () => {
      await queue.push(new SqsJob());
      const popped = await queue.pop();
      expect(popped).not.toBeNull();

      await queue.release(popped!.id, 0);

      const repopped = await queue.pop();
      expect(repopped!.id).toBe(popped!.id);
      expect(repopped!.attempts).toBe(2);
    });

    it('release() honours the delay before the job becomes available again', async () => {
      await queue.push(new SqsJob());
      const popped = await queue.pop();

      await queue.release(popped!.id, 30);

      expect(await queue.pop()).toBeNull();

      vi.advanceTimersByTime(31_000);

      const repopped = await queue.pop();
      expect(repopped!.id).toBe(popped!.id);
      expect(repopped!.attempts).toBe(2);
    });

    it('later() hides delayed jobs until they are due', async () => {
      const job = new SqsJob(9);
      await queue.later(60, job);

      expect(await queue.pop()).toBeNull();

      vi.advanceTimersByTime(59_000);
      expect(await queue.pop()).toBeNull();

      vi.advanceTimersByTime(2_000);
      const popped = await queue.pop();
      expect(popped).not.toBeNull();
      expect(popped!.attempts).toBe(1);
    });

    it('later() accepts a Date as the availability moment', async () => {
      const when = new Date(Date.now() + 30_000);
      await queue.later(when, new SqsJob());

      expect(await queue.pop()).toBeNull();

      vi.advanceTimersByTime(31_000);
      expect(await queue.pop()).not.toBeNull();
    });

    it('delete() removes the reserved job; un-popped jobs stay for a worker', async () => {
      const reserved = new SqsJob(1);
      const queued = new SqsJob(2);
      await queue.push(reserved);
      await queue.push(queued);

      const popped = await queue.pop();
      expect(popped!.id).toBe(reserved.uuid);

      await queue.delete(popped!.id);

      // Deleting by an id this connection never popped is a silent no-op:
      // SQS deletes need the receipt handle a receive returned.
      await queue.delete(queued.uuid);

      const next = await queue.pop();
      expect(next!.id).toBe(queued.uuid);
      expect(await queue.size()).toBe(1);
    });

    it('size() counts jobs across states and clear() empties a queue', async () => {
      await queue.push(new SqsJob(1));
      await queue.push(new SqsJob(2));
      expect(await queue.size()).toBe(2);

      const popped = await queue.pop();
      expect(await queue.size()).toBe(2); // still counted while reserved

      const cleared = await queue.clear();
      expect(cleared).toBe(2);
      expect(await queue.size()).toBe(0);
      expect(await queue.pop()).toBeNull();
      expect(popped).not.toBeNull();
    });

    it('bulk() queues many jobs at once', async () => {
      const jobs = [new SqsJob(1), new SqsJob(2), new SqsJob(3)];
      await queue.bulk(jobs);

      expect(await queue.size()).toBe(3);

      for (const job of jobs) {
        const popped = await queue.pop();
        expect(popped!.id).toBe(job.uuid);
      }
    });

    it('uses named queues independently', async () => {
      await queue.push(new SqsJob(1), 'high');
      await queue.push(new SqsJob(2), 'low');

      expect(await queue.size('high')).toBe(1);
      expect(await queue.size('low')).toBe(1);

      const popped = await queue.pop('high');
      expect(popped!.queue).toBe(`${PREFIX}/high`);
      expect(await queue.pop('low')).not.toBeNull();
    });

    it('manages connection names and default queue resolution', () => {
      driver.setConnectionName('sqs-testing');
      expect(driver.getConnectionName()).toBe('sqs-testing');
      expect(driver.getQueue()).toBe(`${PREFIX}/default`);
      expect(driver.getQueue('emails')).toBe(`${PREFIX}/emails`);
    });
  });
}

runQueueDriverContract('SqsQueue', () => driver);

describe('SqsQueue queue-name resolution', () => {
  it('joins the prefix with a single slash and applies the suffix once', () => {
    const resolved = createDriver({ prefix: `${PREFIX}/`, suffix: '-production' });

    expect(resolved.getQueue('emails')).toBe(`${PREFIX}/emails-production`);
    expect(resolved.getQueue('emails-production')).toBe(`${PREFIX}/emails-production`);
  });

  it('keeps the .fifo extension last when suffixing', () => {
    const resolved = createDriver({ suffix: '-production' });

    expect(resolved.getQueue('events.fifo')).toBe(`${PREFIX}/events-production.fifo`);
  });

  it('uses the bare queue name when no prefix is configured', () => {
    const resolved = createDriver({ prefix: '' });

    expect(resolved.getQueue('default')).toBe('default');
  });

  it('passes a full queue URL through untouched', () => {
    const url = 'https://sqs.eu-west-1.amazonaws.com/999/other';

    expect(driver.getQueue(url)).toBe(url);
  });
});

describe('SqsQueue request shaping', () => {
  it('sends DelaySeconds for later() and omits it for immediate pushes', async () => {
    await driver.push(new SqsJob());
    await driver.later(60, new SqsJob());

    const [immediate, delayed] = client.requests.sendMessage;

    expect(immediate.DelaySeconds).toBeUndefined();
    expect(delayed.DelaySeconds).toBe(60);
  });

  it('includes VisibilityTimeout and WaitTimeSeconds only when configured', async () => {
    await driver.push(new SqsJob());
    await driver.pop();

    const plain = client.requests.receiveMessage[0];
    expect(plain.VisibilityTimeout).toBeUndefined();
    expect(plain.WaitTimeSeconds).toBeUndefined();
    expect(plain.AttributeNames).toEqual(['ApproximateReceiveCount']);
    expect(plain.MaxNumberOfMessages).toBe(1);

    const withTimeouts = createDriver({ visibility_timeout: 45, wait_time_seconds: 10 });
    await withTimeouts.pop();

    expect(client.requests.receiveMessage[1]).toMatchObject({ VisibilityTimeout: 45, WaitTimeSeconds: 10 });
  });

  it('treats block_for as the long-poll window fallback', async () => {
    const blocking = createDriver({ block_for: 7 });
    await blocking.pop();

    expect(client.requests.receiveMessage[0].WaitTimeSeconds).toBe(7);
  });

  it('applies per-queue visibility overrides from queue_attributes', async () => {
    const attributed = createDriver({
      queue_attributes: { high: { visibility_timeout: 120, wait_time_seconds: 5 } },
    });

    await attributed.pop('high');

    expect(client.requests.receiveMessage[0]).toMatchObject({
      QueueUrl: `${PREFIX}/high`,
      VisibilityTimeout: 120,
      WaitTimeSeconds: 5,
    });
  });
});

describe('SqsQueue reservation and attempts', () => {
  it('reports attempts from ApproximateReceiveCount across visibility timeouts', async () => {
    const reserved = createDriver({ visibility_timeout: 10 });

    await reserved.push(new SqsJob());

    const first = await reserved.pop();
    expect(first!.attempts).toBe(1);

    // The worker crashed without releasing: after the timeout the same
    // message is redelivered with an incremented attempt count.
    vi.advanceTimersByTime(11_000);

    const second = await reserved.pop();
    expect(second!.id).toBe(first!.id);
    expect(second!.attempts).toBe(2);
  });

  it('preserves the payload envelope byte-identically, with batch/unique/route metadata', async () => {
    const job = new SqsJob(7);
    (job as any)._batchId = 'batch-99';
    (job as any)._lockKey = 'lock-key';
    (job as any)._lockOwner = 'lock-owner';
    (job as any)._queueRoute = { connection: 'sqs', queue: `${PREFIX}/default` };

    const serialized = JobPayload.serialize(await JobPayload.create(job));

    // Re-serialize the same snapshot through the driver by pushing a raw
    // copy: the body on the queue and the popped payload must match it.
    await driver.pushRaw(serialized);

    const stored = client.messagesFor(`${PREFIX}/default`)[0];
    expect(stored.Body).toBe(serialized);

    const popped = await driver.pop();
    expect(popped!.payload).toBe(serialized);

    const payload = JobPayload.deserialize(popped!.payload);
    expect(payload.batchId).toBe('batch-99');
    expect(payload.lockKey).toBe('lock-key');
    expect(payload.lockOwner).toBe('lock-owner');
    expect(payload.route).toEqual({ connection: 'sqs', queue: `${PREFIX}/default` });
    expect(payload.attempts).toBe(0); // the envelope stays as dispatched
    expect(popped!.attempts).toBe(1); // the receive count carries the attempt
  });

  it('deletes by the popped id, and tolerates unknown ids as no-ops', async () => {
    await driver.push(new SqsJob());
    const popped = await driver.pop();

    await driver.delete(popped!.id);
    await driver.release('never-popped', 10);
    await driver.delete('never-popped');

    expect(client.requests.changeMessageVisibility).toHaveLength(0);
    expect(client.requests.deleteMessage).toHaveLength(1);
    expect(await driver.size()).toBe(0);
  });

  it('survives a redelivery with a stale handle: delete/release stay quiet', async () => {
    await driver.push(new SqsJob());
    const popped = await driver.pop();

    // Model the message having already vanished service-side
    client.failNext('deleteMessage', awsSqsError('ReceiptHandleIsInvalid', 'The input receipt handle is invalid.'));
    await expect(driver.delete(popped!.id)).resolves.toBeUndefined();

    await driver.push(new SqsJob());
    const second = await driver.pop();
    client.failNext(
      'changeMessageVisibility',
      awsSqsError(
        'MessageNotInflight',
        'The receipt handle associated with this message does not have an in-flight message.'
      )
    );
    await expect(driver.release(second!.id, 5)).resolves.toBeUndefined();
  });

  it('clear() purges the queue and forgets tracked handles', async () => {
    await driver.push(new SqsJob());
    const popped = await driver.pop();

    expect(await driver.clear()).toBe(1);

    expect(client.requests.purgeQueue).toEqual([{ QueueUrl: `${PREFIX}/default` }]);
    expect(await driver.size()).toBe(0);

    // The handle from before the purge must not produce another delete call
    const deletesBefore = client.requests.deleteMessage.length;
    await driver.delete(popped!.id);
    expect(client.requests.deleteMessage).toHaveLength(deletesBefore);
  });
});

describe('SqsQueue service-limit validation', () => {
  it('rejects per-message delays beyond 15 minutes with an actionable error', async () => {
    await expect(driver.later(901, new SqsJob())).rejects.toThrow(
      /SQS per-message delays are limited to 900s \(15 minutes\)/
    );

    try {
      await driver.later(new Date(Date.now() + 3_600_000), new SqsJob());
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SqsLimitExceededException);
      expect((error as SqsLimitExceededException).limit).toBe('delay');
    }

    expect(client.requests.sendMessage).toHaveLength(0); // nothing was sent
  });

  it('rejects releases beyond the 12-hour visibility cap', async () => {
    await driver.push(new SqsJob());
    const popped = await driver.pop();

    const error = await driver.release(popped!.id, 43_201).catch((e) => e);

    expect(error).toBeInstanceOf(SqsLimitExceededException);
    expect(error.limit).toBe('visibility-timeout');
    expect(error.message).toMatch(/43200s \(12 hours\)/);
  });

  it('rejects oversized payloads before contacting SQS', async () => {
    const job = new SqsJob(1);
    (job as any).blob = 'x'.repeat(300_000);

    const error = await driver.push(job).catch((e) => e);

    expect(error).toBeInstanceOf(SqsLimitExceededException);
    expect(error.limit).toBe('payload-size');
    expect(client.requests.sendMessage).toHaveLength(0);
  });

  it('checks delays against a configured retention window', async () => {
    const tight = createDriver({ retention_period: 600 });

    const error = await tight.later(700, new SqsJob()).catch((e) => e);

    expect(error).toBeInstanceOf(SqsLimitExceededException);
    expect(error.limit).toBe('retention');
    expect(error.message).toMatch(/discarded before/);
  });

  it('rejects retention configurations past the 14-day service maximum', () => {
    expect(() => createDriver({ retention_period: 2_000_000 })).toThrow(SqsLimitExceededException);
  });

  it('maps an AWS-side oversize rejection onto the same limit error', async () => {
    client.failNext(
      'sendMessage',
      awsSqsError(
        'MessageBodyLengthExceeded',
        'Message body is too long. The length of the message body must be less than 262,144 bytes (256 KiB).'
      )
    );

    const error = await driver.push(new SqsJob()).catch((e) => e);

    expect(error).toBeInstanceOf(SqsLimitExceededException);
    expect(error.limit).toBe('payload-size');
  });
});

describe('SqsQueue FIFO queues', () => {
  it('sets deterministic group and dedup ids by default', async () => {
    const job = new SqsJob(5);
    await driver.push(job, 'events.fifo');
    await driver.push(job, 'events.fifo'); // identical envelope -> identical dedup id

    const [first, second] = client.requests.sendMessage;

    expect(first.MessageGroupId).toBe('events.fifo');
    expect(first.MessageDeduplicationId).toMatch(/^[0-9a-f]{64}$/);
    expect(second.MessageDeduplicationId).toBe(first.MessageDeduplicationId);
    // The fake modelled the 5-minute dedup window: one message stored
    expect(client.messagesFor(`${PREFIX}/events.fifo`)).toHaveLength(1);
  });

  it('reads job messageGroup and deduplicationId hooks', async () => {
    class HookedJob extends SqsJob {
      public messageGroup = () => `tenant-42`;

      public deduplicationId(payload: string): string {
        return `dedup-${this.payloadValue}`;
      }
    }

    await driver.push(new HookedJob(3), 'events.fifo');

    expect(client.requests.sendMessage[0]).toMatchObject({
      MessageGroupId: 'tenant-42',
      MessageDeduplicationId: 'dedup-3',
    });
  });

  it('honours explicit pushRaw options and the fifo_message_group config', async () => {
    await driver.pushRaw(JSON.stringify({ uuid: 'raw-1' }), 'events.fifo', {
      MessageGroupId: 'explicit-group',
      MessageDeduplicationId: 'explicit-dedup',
    });

    expect(client.requests.sendMessage[0]).toMatchObject({
      MessageGroupId: 'explicit-group',
      MessageDeduplicationId: 'explicit-dedup',
    });

    const configured = createDriver({ fifo_message_group: 'worker-group' });
    await configured.push(new SqsJob(), 'events.fifo');

    expect(client.requests.sendMessage[1].MessageGroupId).toBe('worker-group');
  });

  it('rejects delayed pushes onto FIFO queues', async () => {
    const error = await driver.later(60, new SqsJob(), 'events.fifo').catch((e) => e);

    expect(error).toBeInstanceOf(SqsLimitExceededException);
    expect(error.limit).toBe('fifo-delay');
  });

  it('rejects group ids past the 128-character label limit', async () => {
    const error = await driver.pushRaw('{}', 'events.fifo', { MessageGroupId: 'g'.repeat(129) }).catch((e) => e);

    expect(error).toBeInstanceOf(SqsLimitExceededException);
    expect(error.limit).toBe('fifo-label');
  });

  it('serves FIFO messages strictly per group, so ordering survives', async () => {
    await driver.pushRaw(JSON.stringify({ uuid: 'a1' }), 'events.fifo', {
      MessageGroupId: 'a',
      MessageDeduplicationId: 'd1',
    });
    await driver.pushRaw(JSON.stringify({ uuid: 'b1' }), 'events.fifo', {
      MessageGroupId: 'b',
      MessageDeduplicationId: 'd2',
    });
    await driver.pushRaw(JSON.stringify({ uuid: 'a2' }), 'events.fifo', {
      MessageGroupId: 'a',
      MessageDeduplicationId: 'd3',
    });

    const first = await driver.pop('events.fifo');
    const second = await driver.pop('events.fifo');
    expect(JSON.parse(first!.payload).uuid).toBe('a1');
    // Group a is held while a1 is in flight, so group b delivers next
    expect(JSON.parse(second!.payload).uuid).toBe('b1');

    await driver.delete(first!.id);
    await driver.delete(second!.id);

    // a2 is only served once its predecessor in group a has been settled
    const third = await driver.pop('events.fifo');
    expect(JSON.parse(third!.payload).uuid).toBe('a2');
  });
});

describe('SqsQueue provider error mapping', () => {
  it('maps missing queues to QueueDoesNotExistException on every operation', async () => {
    client.autoCreateQueues = false; // the queue was never provisioned

    const pushError = await driver.push(new SqsJob()).catch((e) => e);
    expect(pushError).toBeInstanceOf(QueueDoesNotExistException);
    expect(pushError.message).toContain(`${PREFIX}/default] does not exist`);

    await expect(driver.pop()).rejects.toBeInstanceOf(QueueDoesNotExistException);
    await expect(driver.size()).rejects.toBeInstanceOf(QueueDoesNotExistException);
    await expect(driver.clear()).rejects.toBeInstanceOf(QueueDoesNotExistException);
  });

  it('maps auth failures to QueueCredentialsException', async () => {
    client.failNext(
      'sendMessage',
      awsSqsError('InvalidAccessKeyId', 'The AWS Access Key Id you provided does not exist in our records.', 403)
    );

    const error = await driver.push(new SqsJob()).catch((e) => e);

    expect(error).toBeInstanceOf(QueueCredentialsException);
    expect(error.message).toMatch(/rejected by AWS authentication/);
  });

  it('maps throttling to a retryable QueueThrottledException', async () => {
    client.failNext('receiveMessage', awsSqsError('RequestThrottled', 'Slow down', 400));

    await expect(driver.pop()).rejects.toBeInstanceOf(QueueThrottledException);
  });

  it('redacts credential material and keeps the provider error on cause', async () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE';
    client.failNext(
      'sendMessage',
      awsSqsError(
        'OperationNotSupported',
        `Bad credentials X-Amz-Credential=${secret}/20261223/us-east-1/sqs/aws4_request for https://sqs.us-east-1.amazonaws.com/x?X-Amz-Signature=deadbeef`
      )
    );

    const error = await driver.push(new SqsJob()).catch((e) => e);

    expect(error).toBeInstanceOf(SqsQueueException);
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain('deadbeef');
    expect(error.message).toContain('<redacted>');
    expect(error.cause).toBeDefined();
  });

  it('wraps unexpected provider failures as SqsQueueException', async () => {
    client.failNext('getQueueAttributes', awsSqsError('InternalServerError', 'Service temporarily unavailable', 500));

    const error = await driver.size().catch((e) => e);

    expect(error).toBeInstanceOf(SqsQueueException);
    expect(error).not.toBeInstanceOf(QueueThrottledException);
    expect(error.code).toBe('InternalServerError');
    expect(error.statusCode).toBe(500);
  });
});

describe('SqsQueue client resolution', () => {
  it('prefers an injected client and a config client factory', async () => {
    const factoryClient = new FakeSqsClient();
    const fromFactory = new SqsQueue(
      { driver: 'sqs', queue: 'default', prefix: PREFIX, clientFactory: async () => factoryClient },
      undefined
    );

    await fromFactory.push(new SqsJob());

    expect(client.requests.sendMessage).toHaveLength(0);
    expect(factoryClient.requests.sendMessage).toHaveLength(1);
  });

  it('reports a single actionable error when the optional SDK is missing', async () => {
    const sqsModuleName = '@aws-sdk/client-sqs';
    const installed = await import(sqsModuleName).then(
      () => true,
      () => false
    );

    if (installed) {
      // The real SDK is available; constructing a client must work
      const clientInstance = await createSqsClient({ driver: 'sqs', region: 'us-east-1' });
      expect(typeof (clientInstance as any).sendMessage).toBe('function');
      return;
    }

    await expect(createSqsClient({ driver: 'sqs' })).rejects.toThrow(/@aws-sdk\/client-sqs/);
  });

  it('disconnect() leaves an injected client alone and keeps the driver usable', async () => {
    await driver.push(new SqsJob());
    await expect(driver.disconnect()).resolves.toBeUndefined();

    // The injected fake was not destroyed; the driver still resolves it
    const popped = await driver.pop();
    expect(popped).not.toBeNull();
  });
});

describe('SqsQueue misc contract surface', () => {
  it('is registered by the QueueServiceProvider and runs on a config-injected client', async () => {
    const app = new Application('/test');
    app.instance('config', {
      items: {
        queue: {
          default: 'sqs',
          connections: {
            sqs: { driver: 'sqs', queue: 'default', prefix: PREFIX, client },
          },
        },
      },
    });
    app.register(QueueServiceProvider);

    const manager = app.make<QueueManager>('queue');
    const connection = manager.connection('sqs');

    expect(connection).toBeInstanceOf(SqsQueue);
    expect(connection.getConnectionName()).toBe('sqs');

    const job = new SqsJob(8);
    const id = await connection.push(job);
    expect(id).toBe(job.uuid);

    const popped = await connection.pop();
    expect(JobPayload.deserialize(popped!.payload).data.payloadValue).toBe(8);
    await connection.delete(popped!.id);
  });

  it('ships an sqs connection in the fallback configuration (Laravel config/queue.php parity)', () => {
    const app = new Application('/test');
    app.register(QueueServiceProvider);

    const manager = app.make<QueueManager>('queue');

    expect(manager.getConnections()).toContain('sqs');
    expect(manager.getConnectionConfig('sqs').driver).toBe('sqs');
  });

  it('pushRaw() returns the payload uuid and round-trips opaque bodies', async () => {
    const rawPayload = JSON.stringify({ uuid: 'raw-123', job: 'SomeJob', data: {} });

    expect(await driver.pushRaw(rawPayload)).toBe('raw-123');

    const opaqueId = await driver.pushRaw('not-json');
    expect(typeof opaqueId).toBe('string');
    expect(opaqueId.length).toBeGreaterThan(0);

    const first = await driver.pop();
    expect(first!.id).toBe('raw-123');
    expect(first!.payload).toBe(rawPayload);

    // The poison body survives untouched so the worker can delete it
    const poison = await driver.pop();
    expect(poison!.id).toBe('msg-2');
    expect(poison!.payload).toBe('not-json');
    await driver.delete(poison!.id);
    expect(client.requests.deleteMessage).toHaveLength(1);
  });

  it('reports no transaction connection (queue falls back to the default db)', () => {
    expect(driver.getTransactionConnection()).toBeNull();
  });
});
