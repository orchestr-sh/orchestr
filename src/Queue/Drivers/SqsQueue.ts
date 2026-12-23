/**
 * SqsQueue
 *
 * Production-grade Amazon SQS queue driver backed by AWS SDK v3. Jobs ride
 * as message bodies; reservation is SQS's own visibility timeout instead of
 * a stored flag, so a crashed worker's job simply becomes visible again
 * once its timeout elapses. The payload envelope is stored byte-identical
 * (uuid, attempts, batch/chain/unique metadata all survive the round trip),
 * and the attempt count reported to the worker comes from SQS's
 * ApproximateReceiveCount, which increments exactly once per receive.
 *
 * Service limits are validated before a doomed request is ever signed, and
 * the equivalent provider-side rejections are mapped onto the same error,
 * so callers always get an actionable message:
 * - per-message delay is capped at 15 minutes (DelaySeconds <= 900)
 * - visibility timeout (release delays) is capped at 12 hours
 * - message bodies are capped at 256 KiB
 * - delays/releases must fit inside the queue's message-retention window
 *   (14 days at most) or the message would be discarded before delivery
 * - FIFO queues reject per-message delays; the driver sets deterministic
 *   MessageGroupId/MessageDeduplicationId values (overridable per job or
 *   per pushRaw call) when a queue name ends in `.fifo`
 *
 * Provider errors map onto framework exceptions (QueueDoesNotExistException,
 * QueueCredentialsException, QueueThrottledException, SqsLimitExceededException);
 * messages are credential-redacted and never contain message bodies.
 *
 * The AWS SDK is an optional peer dependency. For tests, inject a fake
 * client through the constructor or the connection config's `client`
 * entry; applications can supply their own preconfigured SDK client (or an
 * async `clientFactory`) the same way. Without either, the driver lazily
 * `import('@aws-sdk/client-sqs')` on first use and builds an SQSClient
 * from the connection's region/key/secret/token/endpoint options - a
 * missing install produces one actionable MissingSqsDependencyException.
 *
 * Mirrors Laravel's Illuminate\Queue\SqsQueue (plus the SqsJob release /
 * delete semantics, which live here because this repository's QueueDriver
 * contract addresses jobs by id rather than by a job wrapper object).
 */

import { createHash, randomUUID } from 'crypto';
import type { QueueDriver, QueueDriverJob } from '@/Queue/Contracts/QueueDriver';
import type { TransactionAwareConnection } from '@/Queue/Contracts/QueueDriver';
import type { Job } from '@/Queue/Job';
import type { QueueConnectionConfig } from '@/Queue/QueueManager';
import { MissingSqsDependencyException } from '@/Queue/Exceptions/MissingSqsDependencyException';
import { QueueCredentialsException } from '@/Queue/Exceptions/QueueCredentialsException';
import { QueueDoesNotExistException } from '@/Queue/Exceptions/QueueDoesNotExistException';
import { QueueThrottledException } from '@/Queue/Exceptions/QueueThrottledException';
import { SqsLimitExceededException } from '@/Queue/Exceptions/SqsLimitExceededException';
import { providerCode, providerStatus, SqsQueueException } from '@/Queue/Exceptions/SqsQueueException';
import { JobPayload } from '@/Queue/JobPayload';

/**
 * Structural subset of the AWS SDK v3 SQS client used by this driver.
 * Declaring it locally keeps `@aws-sdk/client-sqs` a true optional peer
 * dependency (no static import, no compile-time type requirement) and
 * allows injecting test doubles.
 */
export interface SqsMessageLike {
  MessageId?: string;
  ReceiptHandle?: string;
  Body?: string;
  Attributes?: Record<string, string>;
}

export interface SqsSendMessageInput {
  QueueUrl: string;
  MessageBody: string;
  DelaySeconds?: number;
  MessageGroupId?: string;
  MessageDeduplicationId?: string;
}

export interface SqsReceiveMessageInput {
  QueueUrl: string;
  MaxNumberOfMessages?: number;
  VisibilityTimeout?: number;
  WaitTimeSeconds?: number;
  AttributeNames?: string[];
}

export interface SqsClientLike {
  sendMessage(input: SqsSendMessageInput): Promise<{ MessageId?: string }>;
  receiveMessage(input: SqsReceiveMessageInput): Promise<{ Messages?: SqsMessageLike[] }>;
  deleteMessage(input: { QueueUrl: string; ReceiptHandle: string }): Promise<unknown>;
  changeMessageVisibility(input: {
    QueueUrl: string;
    ReceiptHandle: string;
    VisibilityTimeout?: number;
  }): Promise<unknown>;
  getQueueAttributes(input: { QueueUrl: string; AttributeNames?: string[] }): Promise<{
    Attributes?: Record<string, string>;
  }>;
  purgeQueue(input: { QueueUrl: string }): Promise<unknown>;
  destroy?(): void;
}

/** Per-queue receive behaviour overrides, Laravel-style queue attributes */
export interface SqsQueueAttributes {
  /** Seconds a popped message stays invisible to other consumers */
  visibility_timeout?: number;
  /** Seconds to long-poll receiveMessage before returning empty */
  wait_time_seconds?: number;
}

export type SqsClientFactory = (config: QueueConnectionConfig) => SqsClientLike | Promise<SqsClientLike>;

/** SQS hard service limits enforced by the driver (seconds / bytes) */
export const SQS_MAX_DELAY_SECONDS = 900; // DelaySeconds ceiling (15 minutes)
export const SQS_MAX_VISIBILITY_TIMEOUT_SECONDS = 43_200; // 12 hours
export const SQS_MAX_PAYLOAD_BYTES = 262_144; // 256 KiB message body
export const SQS_MAX_RETENTION_SECONDS = 1_209_600; // 14 days
export const SQS_MAX_FIFO_LABEL_LENGTH = 128; // MessageGroupId / DeduplicationId

/** Module name lives in a variable so bundlers keep the SDK optional */
const SQS_MODULE = '@aws-sdk/client-sqs';

/** Upper bound on locally tracked receipt handles (crash resilience only) */
const MAX_TRACKED_RECEIPTS = 10_000;

/** AWS error codes treated as "queue is missing" */
const QUEUE_MISSING_CODES = new Set(['QueueDoesNotExist', 'AWS.SimpleQueueService.NonExistentQueue']);

/** AWS error codes treated as "credentials are wrong" */
const CREDENTIAL_CODES = new Set([
  'CredentialsException',
  'CredentialsError',
  'InvalidAccessKeyId',
  'InvalidAccessKeyIdException',
  'SignatureDoesNotMatch',
  'IncompleteSignature',
  'ExpiredToken',
  'ExpiredTokenException',
  'AuthFailure',
  'InvalidClientTokenId',
  'MissingAuthenticationToken',
]);

/** AWS error codes treated as throttling */
const THROTTLE_CODES = new Set([
  'Throttling',
  'ThrottlingException',
  'RequestThrottled',
  'RequestThrottledException',
  'QueueThrottledException',
  'ProvisionedThroughputExceededException',
]);

/** AWS error codes for message bodies past the 256 KiB cap */
const PAYLOAD_SIZE_CODES = new Set(['MessageBodyLengthExceeded', 'BatchEntryTooLong', 'RequestEntryTooLong']);

/**
 * Handles whose loss means the intended end state is already reached:
 * deleting an already-deleted message succeeds, and "releasing" a message
 * that is no longer in flight is exactly what release wants anyway.
 */
const STALE_HANDLE_CODES = new Set(['ReceiptHandleIsInvalid', 'MessageNotInflight']);

function isFifoQueue(queueUrl: string): boolean {
  return queueUrl.toLowerCase().endsWith('.fifo');
}

function isQueueUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '');
}

/**
 * Append the suffix unless the name already ends with it
 * Laravel: Str::finish()
 */
function finish(value: string, suffix: string): string {
  return suffix !== '' && !value.endsWith(suffix) ? `${value}${suffix}` : value;
}

/**
 * Resolve credentials for the SDK client config: an explicit SDK-shaped
 * `credentials` entry wins, then Laravel-style key/secret/token, otherwise
 * undefined falls back to the SDK's ambient credential chain.
 */
function resolveCredentials(config: QueueConnectionConfig): Record<string, any> | (() => any) | undefined {
  const explicit = (config as { credentials?: Record<string, any> | (() => any) }).credentials;

  if (explicit !== undefined && explicit !== null) {
    return explicit;
  }

  if (config.key && config.secret) {
    return {
      accessKeyId: String(config.key),
      secretAccessKey: String(config.secret),
      ...(config.token ? { sessionToken: String(config.token) } : {}),
    };
  }

  return undefined;
}

/**
 * Build the SQS client for a connection config: an injected `client`
 * first, an async `clientFactory` second, and a lazily imported AWS SDK v3
 * SQSClient last. A missing install produces one actionable
 * MissingSqsDependencyException instead of a module-resolution stack trace.
 */
export async function createSqsClient(config: QueueConnectionConfig): Promise<SqsClientLike> {
  const injected = (config as { client?: SqsClientLike }).client;

  if (injected) {
    return injected;
  }

  const factory = (config as { clientFactory?: SqsClientFactory }).clientFactory;

  if (factory) {
    return await factory(config);
  }

  let module: any;

  try {
    module = await import(SQS_MODULE);
  } catch (error) {
    throw new MissingSqsDependencyException(undefined, { cause: error });
  }

  const SqsClient = module?.SQSClient ?? module?.default?.SQSClient;

  if (typeof SqsClient !== 'function') {
    throw new MissingSqsDependencyException(
      `The installed '${SQS_MODULE}' package does not export a usable SQSClient.`
    );
  }

  const clientConfig: Record<string, any> = {
    region: config.region ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1',
    ...(typeof (config as { options?: Record<string, any> }).options === 'object' ? (config as any).options : {}),
  };

  if (config.endpoint) {
    clientConfig.endpoint = String(config.endpoint);
  }

  const credentials = resolveCredentials(config);

  if (credentials !== undefined) {
    clientConfig.credentials = credentials;
  }

  return new SqsClient(clientConfig) as SqsClientLike;
}

export class SqsQueue implements QueueDriver {
  protected connectionName: string = 'sqs';
  protected defaultQueue: string;
  protected prefix: string;
  protected suffix: string;
  /** null leaves visibility to the queue's own AWS setting */
  protected visibilityTimeout: number | null;
  protected waitTimeSeconds: number;
  protected retentionPeriod: number;
  protected queueAttributes: Record<string, SqsQueueAttributes>;
  /** Default FIFO group id override (config `fifo_message_group`) */
  protected fifoMessageGroup: string | null;
  /** Client resolution order: constructor arg > config.client > config.clientFactory > lazy SDK */
  protected client: SqsClientLike | null;
  protected clientPromise: Promise<SqsClientLike> | null = null;
  /** True when this driver built the client itself and may tear it down */
  protected ownsClient: boolean = false;
  /** Job id -> the queue URL and receipt handle needed to finish the message */
  protected received: Map<string, { queueUrl: string; receiptHandle: string }> = new Map();

  constructor(
    protected config: QueueConnectionConfig,
    client?: SqsClientLike
  ) {
    this.defaultQueue = config.queue || 'default';
    this.prefix = typeof config.prefix === 'string' ? config.prefix : '';
    this.suffix = typeof config.suffix === 'string' ? config.suffix : '';

    this.visibilityTimeout = Number.isFinite(config.visibility_timeout)
      ? Math.max(0, Math.floor(config.visibility_timeout))
      : null;
    this.waitTimeSeconds = Number.isFinite(config.wait_time_seconds ?? config.block_for)
      ? Math.max(0, Math.floor(config.wait_time_seconds ?? config.block_for))
      : 0;

    const retention = Number.isFinite(config.retention_period)
      ? Math.floor(config.retention_period)
      : SQS_MAX_RETENTION_SECONDS;

    if (retention < 0 || retention > SQS_MAX_RETENTION_SECONDS) {
      throw new SqsLimitExceededException(
        `The configured retention_period [${retention}s] is outside SQS's message-retention range ` +
          `(up to ${SQS_MAX_RETENTION_SECONDS}s / 14 days).`,
        'retention'
      );
    }

    this.retentionPeriod = retention;
    this.queueAttributes =
      typeof config.queue_attributes === 'object' && config.queue_attributes !== null ? config.queue_attributes : {};
    this.fifoMessageGroup = typeof config.fifo_message_group === 'string' ? config.fifo_message_group : null;

    const configuredClient =
      typeof config.client === 'object' && config.client !== null ? (config.client as SqsClientLike) : null;
    this.client = client ?? configuredClient;
    this.ownsClient = this.client === null;
  }

  /**
   * Resolve the effective client, creating it at most once. A rejected
   * creation (missing SDK, bad config) is retried on the next call.
   */
  protected async getClient(): Promise<SqsClientLike> {
    if (this.client) {
      return this.client;
    }

    if (!this.clientPromise) {
      this.clientPromise = createSqsClient(this.config);

      this.clientPromise.catch(() => {
        this.clientPromise = null;
      });
    }

    try {
      this.client = await this.clientPromise;
    } catch (error) {
      this.clientPromise = null;

      throw error;
    }

    this.ownsClient = true;

    return this.client;
  }

  /**
   * Close a client this driver created (injected clients - constructor or
   * config - belong to whoever provided them and are left alone).
   */
  async disconnect(): Promise<void> {
    if (!this.ownsClient) {
      return;
    }

    const client = this.client;
    this.client = null;
    this.clientPromise = null;

    if (client && typeof client.destroy === 'function') {
      client.destroy();
    }
  }

  // --- Queue name resolution ---

  /**
   * Resolve a queue argument into the SQS queue URL: a full URL passes
   * through untouched; otherwise the configured prefix is joined, the
   * suffix is appended (before a `.fifo` extension, which stays last),
   * and an empty argument falls back to the connection's default queue.
   * Laravel: SqsQueue::getQueue()/suffixQueue()
   */
  getQueue(queue?: string): string {
    const name = queue || this.defaultQueue;

    if (isQueueUrl(name)) {
      return name;
    }

    if (name.toLowerCase().endsWith('.fifo')) {
      const core = name.slice(0, -'.fifo'.length);

      return `${this.baseUrl()}${finish(core, this.suffix)}.fifo`;
    }

    return `${this.baseUrl()}${finish(name, this.suffix)}`;
  }

  /** Prefix joined with a single trailing slash (absent when no prefix) */
  protected baseUrl(): string {
    if (!this.prefix) {
      return '';
    }

    return `${this.prefix.replace(/\/+$/, '')}/`;
  }

  /**
   * The plain queue name a resolved URL came from (last path segment), used
   * as the deterministic default FIFO message group id.
   */
  protected queueLabel(queueUrl: string): string {
    const stripped = queueUrl.replace(/\/+$/, '').split('/').pop() ?? queueUrl;

    try {
      return decodeURIComponent(stripped);
    } catch {
      return stripped;
    }
  }

  /**
   * Per-queue receive overrides; config keys may be raw queue names or
   * resolved URLs (matched through getQueue, Laravel-style).
   */
  protected attributesFor(queue: string | undefined, queueUrl: string): SqsQueueAttributes {
    for (const [key, attributes] of Object.entries(this.queueAttributes)) {
      if (key === (queue ?? this.defaultQueue) || this.getQueue(key) === queueUrl) {
        return attributes ?? {};
      }
    }

    return {};
  }

  // --- QueueDriver contract ---

  /**
   * Approximate total of visible, delayed and in-flight messages, matching
   * Laravel's size() over the three SQS queue attributes.
   */
  async size(queue?: string): Promise<number> {
    const client = await this.getClient();
    const queueUrl = this.getQueue(queue);

    let response: { Attributes?: Record<string, string> };

    try {
      response = await client.getQueueAttributes({
        QueueUrl: queueUrl,
        AttributeNames: [
          'ApproximateNumberOfMessages',
          'ApproximateNumberOfMessagesDelayed',
          'ApproximateNumberOfMessagesNotVisible',
        ],
      });
    } catch (error) {
      throw this.mapError('GetQueueAttributes', queueUrl, error);
    }

    const attributes = response?.Attributes ?? {};
    const numeric = (value: string | undefined): number => {
      const parsed = Number(value);

      return Number.isFinite(parsed) ? parsed : 0;
    };

    return (
      numeric(attributes.ApproximateNumberOfMessages) +
      numeric(attributes.ApproximateNumberOfMessagesDelayed) +
      numeric(attributes.ApproximateNumberOfMessagesNotVisible)
    );
  }

  /**
   * Push a job onto the queue. Returns the payload uuid (the repository's
   * driver contract); the SQS MessageId for the stored message is available
   * through pushRaw() and the client itself.
   */
  async push(job: Job, queue?: string): Promise<string> {
    const payload = await JobPayload.create(job);

    await this.send(JobPayload.serialize(payload), queue, { delaySeconds: 0, job });

    return payload.uuid;
  }

  /**
   * Push a raw payload string onto the queue. Returns the payload's uuid
   * when the body carries one, the SQS MessageId otherwise.
   */
  async pushRaw(payload: string, queue?: string, options?: Record<string, any>): Promise<string> {
    let uuid: string | null = null;

    try {
      uuid = JobPayload.deserialize(payload).uuid || null;
    } catch {
      uuid = null;
    }

    const messageId = await this.send(payload, queue, {
      delaySeconds: this.secondsUntil(options?.delay ?? 0),
      messageGroupId: options?.MessageGroupId ?? options?.message_group_id,
      messageDeduplicationId: options?.MessageDeduplicationId ?? options?.message_deduplication_id,
    });

    return uuid ?? (messageId !== '' ? messageId : randomUUID());
  }

  /**
   * Push a job after a delay. SQS delays whole messages, so the delay rides
   * as DelaySeconds (standard queues only, max 15 minutes); longer waits
   * need the scheduler or another driver and raise SqsLimitExceededException
   * instead of an opaque AWS rejection.
   */
  async later(delay: number | Date, job: Job, queue?: string): Promise<string> {
    const payload = await JobPayload.create(job);

    await this.send(JobPayload.serialize(payload), queue, { delaySeconds: this.secondsUntil(delay), job });

    return payload.uuid;
  }

  async bulk(jobs: Job[], queue?: string): Promise<void> {
    for (const job of jobs) {
      await this.push(job, queue);
    }
  }

  /**
   * Pop (reserve) the next job. The message's VisibilityTimeout keeps it
   * hidden from other consumers until it is deleted or released; when no
   * visibility_timeout is configured the queue's own AWS setting applies.
   * Attempts come from ApproximateReceiveCount, so every receive - first
   * delivery, release, or crashed-worker timeout - increments exactly one.
   */
  async pop(queue?: string): Promise<QueueDriverJob | null> {
    const client = await this.getClient();
    const queueUrl = this.getQueue(queue);
    const attributes = this.attributesFor(queue, queueUrl);
    const configuredVisibility = attributes.visibility_timeout;
    const visibilityTimeout =
      typeof configuredVisibility === 'number' && Number.isFinite(configuredVisibility)
        ? Math.max(0, Math.floor(configuredVisibility))
        : this.visibilityTimeout;
    const configuredWait = attributes.wait_time_seconds;
    const waitTimeSeconds =
      typeof configuredWait === 'number' && Number.isFinite(configuredWait)
        ? Math.max(0, Math.floor(configuredWait))
        : this.waitTimeSeconds;

    let response: { Messages?: SqsMessageLike[] };

    try {
      response = await client.receiveMessage({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 1,
        AttributeNames: ['ApproximateReceiveCount'],
        ...(visibilityTimeout !== null && visibilityTimeout > 0 ? { VisibilityTimeout: visibilityTimeout } : {}),
        ...(waitTimeSeconds > 0 ? { WaitTimeSeconds: waitTimeSeconds } : {}),
      });
    } catch (error) {
      throw this.mapError('ReceiveMessage', queueUrl, error);
    }

    const message = response?.Messages?.[0];

    // Nothing available (or an untrackable message with no receipt handle).
    if (!message || !message.ReceiptHandle) {
      return null;
    }

    const now = Math.floor(Date.now() / 1000);
    const id = this.jobIdFor(message);

    this.remember(id, queueUrl, message.ReceiptHandle);

    const reported = Number(message.Attributes?.ApproximateReceiveCount);

    return {
      id,
      queue: queueUrl,
      // The envelope round-trips byte-identical; a poison body the worker
      // cannot deserialize is deleted by the worker, ending the loop.
      payload: message.Body ?? '',
      attempts: Number.isFinite(reported) && reported > 0 ? reported : 1,
      reservedAt: now,
      availableAt: now,
      createdAt: now,
    };
  }

  /**
   * Release a reserved job: ChangeMessageVisibility makes the message
   * visible again after `delay` seconds (0 = immediately). Delays beyond
   * SQS's 12-hour visibility cap - or beyond the retention window, where
   * the message would expire unseen - raise SqsLimitExceededException.
   */
  async release(id: string, delay: number = 0): Promise<void> {
    const entry = this.received.get(id);

    // Unknown id: either never popped by this connection or already handled.
    // SQS returns the message to the queue on its own once the visibility
    // timeout elapses, so there is nothing (and nothing safe) to do here.
    if (!entry) {
      return;
    }

    const timeout = Math.max(0, Math.ceil(delay));

    this.assertVisibilityTimeout(timeout, entry.queueUrl);

    const client = await this.getClient();

    try {
      await client.changeMessageVisibility({
        QueueUrl: entry.queueUrl,
        ReceiptHandle: entry.receiptHandle,
        VisibilityTimeout: timeout,
      });
    } catch (error) {
      // The message is no longer in flight: it is (or will be) visible again,
      // which is exactly what the release asked for.
      if (STALE_HANDLE_CODES.has(providerCode(error) ?? '')) {
        this.received.delete(id);
        return;
      }

      throw this.mapError('ChangeMessageVisibility', entry.queueUrl, error);
    }

    this.received.delete(id);
  }

  /**
   * Delete a reserved (or already handled) job from the queue. Success on
   * an unknown id or a stale receipt handle: the message is gone either
   * way, and deletes must stay idempotent for worker crash recovery.
   */
  async delete(id: string): Promise<void> {
    const entry = this.received.get(id);

    if (!entry) {
      return;
    }

    const client = await this.getClient();

    try {
      await client.deleteMessage({ QueueUrl: entry.queueUrl, ReceiptHandle: entry.receiptHandle });
    } catch (error) {
      if (!STALE_HANDLE_CODES.has(providerCode(error) ?? '')) {
        throw this.mapError('DeleteMessage', entry.queueUrl, error);
      }
    }

    this.received.delete(id);
  }

  /**
   * Delete all jobs from a queue via PurgeQueue. Returns the approximate
   * count observed before the purge (SQS purges are asynchronous, so this
   * is a best-effort snapshot like Laravel's tap(size)).
   */
  async clear(queue?: string): Promise<number> {
    const client = await this.getClient();
    const queueUrl = this.getQueue(queue);
    const count = await this.size(queue);

    try {
      await client.purgeQueue({ QueueUrl: queueUrl });
    } catch (error) {
      throw this.mapError('PurgeQueue', queueUrl, error);
    }

    for (const [id, entry] of this.received) {
      if (entry.queueUrl === queueUrl) {
        this.received.delete(id);
      }
    }

    return count;
  }

  getConnectionName(): string {
    return this.connectionName;
  }

  setConnectionName(name: string): void {
    this.connectionName = name;
  }

  /**
   * The transaction system does not cover SQS queues; fall back to the
   * application default connection by returning null (the QueueManager
   * handles the fallback through the container).
   */
  getTransactionConnection(): TransactionAwareConnection | null {
    return null;
  }

  /**
   * The underlying SQS client (created lazily when needed)
   * Laravel: SqsQueue::getSqs()
   */
  async getSqs(): Promise<SqsClientLike> {
    return this.getClient();
  }

  // --- Internals ---

  /**
   * Delay seconds from now until a delay expressed in seconds or as a
   * Date; past moments resolve to 0 (deliver immediately).
   * Laravel: InteractsWithTime::secondsUntil
   */
  protected secondsUntil(delay: number | Date | undefined): number {
    if (delay instanceof Date) {
      return Math.max(0, Math.ceil((delay.getTime() - Date.now()) / 1000));
    }

    if (typeof delay !== 'number' || !Number.isFinite(delay)) {
      return 0;
    }

    return Math.max(0, Math.ceil(delay));
  }

  /**
   * Send one prepared body, validating every service limit and applying
   * FIFO metadata first. Returns the SQS MessageId (empty string when the
   * client does not report one).
   */
  protected async send(
    body: string,
    queue: string | undefined,
    options: {
      delaySeconds: number;
      job?: Job | null;
      messageGroupId?: string;
      messageDeduplicationId?: string;
    }
  ): Promise<string> {
    const queueUrl = this.getQueue(queue);

    this.assertPayloadSize(body, queueUrl);

    const fifo = isFifoQueue(queueUrl);

    if (fifo && options.delaySeconds > 0) {
      throw new SqsLimitExceededException(
        `SQS FIFO queues do not support per-message delays: cannot delay a message ${options.delaySeconds}s on ` +
          `[${queueUrl}]. Use the queue's default delay setting (which applies to every message) or a standard ` +
          `queue for timed delivery.`,
        'fifo-delay',
        queueUrl
      );
    }

    if (!fifo && options.delaySeconds > 0) {
      this.assertDelayAllowed(options.delaySeconds, queueUrl);
    }

    const input: SqsSendMessageInput = { QueueUrl: queueUrl, MessageBody: body };

    if (!fifo && options.delaySeconds > 0) {
      input.DelaySeconds = options.delaySeconds;
    }

    if (fifo) {
      input.MessageGroupId = this.fifoMessageGroupId(options.job, options.messageGroupId, queue, queueUrl);
      input.MessageDeduplicationId = this.fifoDeduplicationId(options.job, body, options.messageDeduplicationId, queue);
    }

    const client = await this.getClient();

    try {
      const result = await client.sendMessage(input);

      return typeof result?.MessageId === 'string' ? result.MessageId : '';
    } catch (error) {
      throw this.mapError('SendMessage', queueUrl, error);
    }
  }

  /**
   * Deterministic FIFO group id: explicit option, then the job's
   * `messageGroup` property/method, then the connection-wide
   * `fifo_message_group` config, then the queue name itself (every message
   * on that queue shares one ordered group), Laravel-style.
   */
  protected fifoMessageGroupId(
    job: Job | null | undefined,
    explicit: string | undefined,
    queue: string | undefined,
    queueUrl: string
  ): string {
    const queueName = queue || this.defaultQueue;
    let group = explicit ?? this.jobMessageGroup(job);

    if (group === null) {
      group = this.fifoMessageGroup ?? this.queueLabel(this.getQueue(queueName));
    }

    return this.assertFifoLabel(group, 'MessageGroupId', queueUrl);
  }

  /**
   * Deterministic FIFO deduplication id: explicit option, then the job's
   * `deduplicationId(payload, queue)` / `deduplicator` hooks, then the
   * SHA-256 of the body - stable for identical payloads (content-based
   * deduplication, as older Laravel releases used), distinct for every
   * distinct dispatch since each payload carries its own uuid.
   */
  protected fifoDeduplicationId(
    job: Job | null | undefined,
    body: string,
    explicit: string | undefined,
    queue: string | undefined
  ): string {
    const queueName = queue || this.defaultQueue;
    let dedup = explicit ?? this.jobDeduplicationId(job, body, queueName);

    if (dedup === null) {
      dedup = createHash('sha256').update(body).digest('hex');
    }

    return this.assertFifoLabel(dedup, 'MessageDeduplicationId', this.getQueue(queueName));
  }

  /** Laravel: $job->messageGroup ?? $job->messageGroup() */
  protected jobMessageGroup(job: Job | null | undefined): string | null {
    const candidate = job as Record<string, any> | null | undefined;

    if (!candidate) {
      return null;
    }

    const value = typeof candidate.messageGroup === 'function' ? candidate.messageGroup() : candidate.messageGroup;

    return value === undefined || value === null || value === '' ? null : String(value);
  }

  /** Laravel: $job->deduplicator(payload, queue) ?? $job->deduplicationId(payload, queue) */
  protected jobDeduplicationId(job: Job | null | undefined, payload: string, queue: string): string | null {
    const candidate = job as Record<string, any> | null | undefined;

    if (!candidate) {
      return null;
    }

    const hook =
      typeof candidate.deduplicator === 'function'
        ? candidate.deduplicator
        : typeof candidate.deduplicationId === 'function'
          ? candidate.deduplicationId
          : undefined;

    if (!hook) {
      return null;
    }

    const value = hook.call(candidate, payload, queue);

    return value === undefined || value === null || value === '' ? null : String(value);
  }

  protected assertFifoLabel(
    value: string,
    label: 'MessageGroupId' | 'MessageDeduplicationId',
    queueUrl: string
  ): string {
    if (value.length === 0 || value.length > SQS_MAX_FIFO_LABEL_LENGTH) {
      throw new SqsLimitExceededException(
        `The SQS ${label} must be between 1 and ${SQS_MAX_FIFO_LABEL_LENGTH} characters for queue [${queueUrl}].`,
        'fifo-label',
        queueUrl
      );
    }

    return value;
  }

  protected assertPayloadSize(body: string, queueUrl: string): void {
    const bytes = Buffer.byteLength(body);

    if (bytes > SQS_MAX_PAYLOAD_BYTES) {
      throw new SqsLimitExceededException(
        `Payload exceeds the maximum SQS message body size (${SQS_MAX_PAYLOAD_BYTES} bytes / 256 KiB): this one is ` +
          `${bytes} bytes for queue [${queueUrl}]. Reduce the payload size, or store the data elsewhere and pass a reference.`,
        'payload-size',
        queueUrl
      );
    }
  }

  protected assertDelayAllowed(delaySeconds: number, queueUrl: string): void {
    if (delaySeconds > SQS_MAX_DELAY_SECONDS) {
      throw new SqsLimitExceededException(
        `SQS per-message delays are limited to ${SQS_MAX_DELAY_SECONDS}s (15 minutes); cannot delay a message ` +
          `${delaySeconds}s on [${queueUrl}]. Run the wait through the scheduler, use a queue default delay, or ` +
          `pick a driver without this limit (database/redis).`,
        'delay',
        queueUrl
      );
    }

    if (delaySeconds >= this.retentionPeriod) {
      throw new SqsLimitExceededException(
        `Cannot delay a message ${delaySeconds}s on [${queueUrl}]: the queue's message-retention window is ` +
          `${this.retentionPeriod}s, so the message would be discarded before it ever becomes visible.`,
        'retention',
        queueUrl
      );
    }
  }

  protected assertVisibilityTimeout(timeout: number, queueUrl: string): void {
    if (timeout > SQS_MAX_VISIBILITY_TIMEOUT_SECONDS) {
      throw new SqsLimitExceededException(
        `SQS visibility timeouts are limited to ${SQS_MAX_VISIBILITY_TIMEOUT_SECONDS}s (12 hours); cannot release ` +
          `a message with a ${timeout}s delay on [${queueUrl}].`,
        'visibility-timeout',
        queueUrl
      );
    }

    if (timeout >= this.retentionPeriod) {
      throw new SqsLimitExceededException(
        `Cannot keep a message invisible for ${timeout}s on [${queueUrl}]: the queue's message-retention window ` +
          `is ${this.retentionPeriod}s, so the message would be discarded before it becomes visible again.`,
        'retention',
        queueUrl
      );
    }
  }

  /**
   * The job id for a received message: the payload's uuid when the body is
   * a readable envelope (stable across redeliveries, matching the id push
   * returns), the SQS MessageId otherwise (poison bodies keep an id the
   * worker can delete by).
   */
  protected jobIdFor(message: SqsMessageLike): string {
    try {
      const uuid = JobPayload.deserialize(message.Body ?? '').uuid;

      if (typeof uuid === 'string' && uuid !== '') {
        return uuid;
      }
    } catch {
      // Poison payload - fall through to the SQS-side identifiers
    }

    return message.MessageId ?? randomUUID();
  }

  /** Track a receipt handle, evicting the oldest when a worker crashed out */
  protected remember(id: string, queueUrl: string, receiptHandle: string): void {
    if (this.received.size >= MAX_TRACKED_RECEIPTS) {
      const oldest = this.received.keys().next();

      if (!oldest.done) {
        this.received.delete(oldest.value);
      }
    }

    this.received.set(id, { queueUrl, receiptHandle });
  }

  /**
   * Map a provider error onto the framework's queue exceptions. Missing
   * queues, credential problems, throttling and oversized bodies get their
   * own actionable class; everything else keeps the original on `cause`
   * inside an SqsQueueException. Messages never contain credentials and
   * the driver never logs message bodies.
   */
  protected mapError(operation: string, queueUrl: string, error: unknown): Error {
    const code = providerCode(error) ?? '';
    const status = providerStatus(error);
    const message = errorMessage(error);

    if (QUEUE_MISSING_CODES.has(code) || (status === 400 && /queue.*does not exist/i.test(message))) {
      return new QueueDoesNotExistException(operation, queueUrl, error);
    }

    if (CREDENTIAL_CODES.has(code) || status === 403) {
      return new QueueCredentialsException(operation, queueUrl, error);
    }

    if (THROTTLE_CODES.has(code) || status === 503) {
      return new QueueThrottledException(operation, queueUrl, error);
    }

    if (PAYLOAD_SIZE_CODES.has(code) || /message body is too long|body size exceeds|too long \(size:/i.test(message)) {
      return new SqsLimitExceededException(
        `The SQS ${operation} request for queue [${queueUrl}] exceeded the maximum message body size of ` +
          `${SQS_MAX_PAYLOAD_BYTES} bytes (256 KiB). Reduce the payload size, or store the data elsewhere and ` +
          `pass a reference.`,
        'payload-size',
        queueUrl,
        { cause: error }
      );
    }

    return new SqsQueueException(operation, queueUrl, error);
  }
}
