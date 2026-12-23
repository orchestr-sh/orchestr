/**
 * Opt-in SQS driver integration against a live queue
 *
 * These tests need the optional @aws-sdk/client-sqs peer dependency AND a
 * reachable queue (Amazon SQS itself, or LocalStack/SQS-Mock included).
 * They stay skipped in normal runs; opt in with:
 *
 *   ORCHESTR_SQS_TEST=1 \
 *   ORCHESTR_SQS_QUEUE_URL=https://sqs.us-east-1.amazonaws.com/123456789012/orchestr-queue \
 *   npm test
 *
 * (AWS credentials come from the ambient credential chain, or from the
 * standard AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_DEFAULT_REGION
 * environment variables.)
 *
 * A FIFO variant additionally runs when ORCHESTR_SQS_FIFO_QUEUE_URL points
 * at a content-deduplicated FIFO queue. The delay test waits on real service
 * timing, so keep the delay small; the queue's own default delay and
 * visibility settings should be 0 for predictable behaviour.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { SqsQueue, createSqsClient } from '@/Queue/Drivers/SqsQueue';
import { Job } from '@/Queue/Job';
import { JobPayload } from '@/Queue/JobPayload';

const sqsModuleName = '@aws-sdk/client-sqs';
const sqsInstalled = await import(sqsModuleName).then(
  () => true,
  () => false
);

const queueUrl = process.env.ORCHESTR_SQS_QUEUE_URL ?? '';
const fifoQueueUrl = process.env.ORCHESTR_SQS_FIFO_QUEUE_URL ?? '';
const WITH_REAL_SQS = process.env.ORCHESTR_SQS_TEST === '1' && sqsInstalled && queueUrl !== '';

class LiveJob extends Job {
  public marker: string;

  constructor(marker: string) {
    super();
    this.marker = marker;
  }

  async handle(): Promise<void> {}
}

let driver: SqsQueue;

beforeAll(async () => {
  driver = new SqsQueue({
    driver: 'sqs',
    queue: queueUrl,
    region: process.env.AWS_DEFAULT_REGION ?? 'us-east-1',
    key: process.env.AWS_ACCESS_KEY_ID,
    secret: process.env.AWS_SECRET_ACCESS_KEY,
    token: process.env.AWS_SESSION_TOKEN,
    visibility_timeout: 15,
  });
});

describe.skipIf(!WITH_REAL_SQS)('SqsQueue against a live queue', () => {
  it('pushes, pops with an incremented attempt count, and deletes the message', async () => {
    const marker = `orchestr-${Date.now()}`;
    const job = new LiveJob(marker);

    const id = await driver.push(job, queueUrl);
    expect(id).toBe(job.uuid);

    const popped = await driver.pop(queueUrl);
    expect(popped).not.toBeNull();
    expect(popped!.id).toBe(job.uuid);
    expect(popped!.attempts).toBeGreaterThanOrEqual(1);

    // The envelope survives the round trip byte-identically
    const payload = JobPayload.deserialize(popped!.payload);
    expect(payload.uuid).toBe(job.uuid);
    expect(payload.data.marker).toBe(marker);

    await driver.delete(popped!.id);
  });

  it('hides delayed messages until DelaySeconds elapse, then delivers them', async () => {
    const job = new LiveJob(`orchestr-delayed-${Date.now()}`);
    await driver.later(20, job, queueUrl);

    // Receive immediately: the message must still be in the delay window.
    const early = await driver.pop(queueUrl);
    if (early) {
      await driver.release(early.id, 0);
      expect.unreachable('a 20s-delayed SQS message was delivered immediately');
    }

    await new Promise((resolve) => setTimeout(resolve, 25_000));

    const popped = await driver.pop(queueUrl);
    expect(popped).not.toBeNull();
    expect(JobPayload.deserialize(popped!.payload).uuid).toBe(job.uuid);

    await driver.delete(popped!.id);
  }, 90_000);

  it('sizes and purges the queue via GetQueueAttributes / PurgeQueue', async () => {
    await driver.push(new LiveJob(`orchestr-size-${Date.now()}`), queueUrl);

    expect(await driver.size(queueUrl)).toBeGreaterThanOrEqual(1);

    await driver.clear(queueUrl);
    // Purge is asynchronous service-side; only assert the call succeeded.
  });
});

describe.skipIf(!WITH_REAL_SQS || fifoQueueUrl === '')('SqsQueue against a live FIFO queue', () => {
  it('accepts deterministic group/dedup metadata and serves the message back', async () => {
    const body = JSON.stringify({ uuid: `orchestr-fifo-${Date.now()}`, job: 'Live', data: {} });

    await driver.pushRaw(body, fifoQueueUrl);

    const popped = await driver.pop(fifoQueueUrl);
    expect(popped).not.toBeNull();
    expect(popped!.payload).toBe(body);

    await driver.delete(popped!.id);
  });
});

// The client factory stays injectable for applications with custom SDK config.
describe.skipIf(!WITH_REAL_SQS)('createSqsClient against live credentials', () => {
  it('builds a usable SDK client', async () => {
    const client = await createSqsClient({ driver: 'sqs', region: process.env.AWS_DEFAULT_REGION ?? 'us-east-1' });

    const attributes = await client.getQueueAttributes({
      QueueUrl: queueUrl,
      AttributeNames: ['ApproximateNumberOfMessages'],
    });

    expect(attributes.Attributes?.ApproximateNumberOfMessages).toBeDefined();
  });
});
