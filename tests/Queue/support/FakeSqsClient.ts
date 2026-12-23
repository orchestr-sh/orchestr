/**
 * In-memory Amazon SQS test double
 *
 * Models the subset of the service the SqsQueue driver touches, with real
 * SQS semantics so the driver is exercised honestly:
 * - DelaySeconds hides messages until they are due
 * - receiveMessage makes a message invisible for VisibilityTimeout and
 *   increments ApproximateReceiveCount (the driver's attempt source)
 * - deleteMessage finishes a message by receipt handle; stale handles fail
 *   like the service does (ReceiptHandleIsInvalid)
 * - changeMessageVisibility re-times an in-flight message
 * - FIFO queues require MessageGroupId, reject DelaySeconds, deduplicate on
 *   MessageDeduplicationId inside the 5-minute window, and serve one group
 *   at a time in strict enqueue order
 * - unknown queue URLs fail with the service's NonExistentQueue error
 *
 * Requests are recorded per operation for assertions, and forced failures
 * can be injected per operation to drive the error-mapping paths.
 */

import type { SqsClientLike, SqsMessageLike, SqsQueueAttributes } from '@/Queue/Drivers/SqsQueue';

const MAX_MESSAGE_BYTES = 262_144;
const DEDUP_WINDOW_SECONDS = 300;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Shape an AWS SDK v3 client rejection has for SQS (name + $metadata),
 * matching what the driver's error mapper inspects.
 */
export function awsSqsError(name: string, message: string, httpStatusCode = 400): Error {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode } });
}

interface FakeMessage {
  MessageId: string;
  Body: string;
  seq: number;
  availableAt: number;
  visibleAt: number;
  receiveCount: number;
  MessageGroupId?: string;
  MessageDeduplicationId?: string;
}

interface FakeQueue {
  url: string;
  messages: FakeMessage[];
  handles: Map<string, FakeMessage>;
  /** FIFO content-dedup records: id -> last accepted time and message */
  dedup: Map<string, { at: number; messageId: string }>;
  visibilityTimeout: number;
}

export class FakeSqsClient implements SqsClientLike {
  queues: Map<string, FakeQueue> = new Map();

  /** Every request per operation, in order */
  requests: Record<string, Array<Record<string, any>>> = {
    sendMessage: [],
    receiveMessage: [],
    deleteMessage: [],
    changeMessageVisibility: [],
    getQueueAttributes: [],
    purgeQueue: [],
  };

  /** When true (default), sending/receiving auto-provisions unknown queues */
  autoCreateQueues: boolean = true;

  /** Queues report an empty receive once (models long-poll timeouts) */
  receiveEmptyOnce = new Set<string>();

  protected messageIdCounter = 0;
  protected handleCounter = 0;

  /** Queued per-operation failures: each throws once, before the model runs */
  protected failures: Map<string, Error[]> = new Map();

  createQueue(url: string, attributes: SqsQueueAttributes = {}): FakeQueue {
    const queue = this.queues.get(url) ?? {
      url,
      messages: [],
      handles: new Map(),
      dedup: new Map(),
      visibilityTimeout: attributes.visibility_timeout ?? 30,
    };

    this.queues.set(url, queue);

    return queue;
  }

  deleteQueue(url: string): void {
    this.queues.delete(url);
  }

  /** Make the next `operation` call reject with the given error */
  failNext(operation: keyof FakeSqsClient['requests'], error: Error): void {
    const queued = this.failures.get(operation) ?? [];
    queued.push(error);
    this.failures.set(operation, queued);
  }

  /** All messages currently stored on a queue (test inspection helper) */
  messagesFor(url: string): FakeMessage[] {
    return [...(this.queues.get(url)?.messages ?? [])];
  }

  protected next(operation: string): void {
    const queued = this.failures.get(operation);

    if (queued && queued.length > 0) {
      throw queued.shift();
    }
  }

  protected requireQueue(url: string): FakeQueue {
    const queue = this.queues.get(url);

    if (queue) {
      return queue;
    }

    if (this.autoCreateQueues) {
      return this.createQueue(url);
    }

    throw awsSqsError(
      'AWS.SimpleQueueService.NonExistentQueue',
      'The specified queue does not exist for this wsdl version.'
    );
  }

  async sendMessage(input: Record<string, any>): Promise<{ MessageId: string }> {
    this.requests.sendMessage.push(input);
    this.next('sendMessage');

    if (typeof input.MessageBody !== 'string' || Buffer.byteLength(input.MessageBody) > MAX_MESSAGE_BYTES) {
      throw awsSqsError(
        'MessageBodyLengthExceeded',
        'Message body is too long. The length of the message body must be less than 262,144 bytes (256 KiB).'
      );
    }

    const fifo = String(input.QueueUrl).endsWith('.fifo');
    const queue = this.requireQueue(input.QueueUrl);

    if (fifo && !input.MessageGroupId) {
      throw awsSqsError('InvalidAttributeName', 'The request must contain the parameter MessageGroupId.');
    }

    if (!fifo && input.MessageGroupId) {
      throw awsSqsError('InvalidAttributeName', 'The request contains MessageGroupId, which is not supported.');
    }

    if (fifo && input.DelaySeconds) {
      throw awsSqsError(
        'InvalidArgument',
        `Value ${input.DelaySeconds} in parameter DelaySeconds is not supported by this operation for FIFO queues.`
      );
    }

    if (fifo) {
      const dedupId = String(input.MessageDeduplicationId);
      const previous = queue.dedup.get(dedupId);

      if (previous && nowSeconds() - previous.at < DEDUP_WINDOW_SECONDS) {
        // Duplicate within the window: accepted silently, original id returned
        return { MessageId: previous.messageId };
      }
    }

    const message: FakeMessage = {
      MessageId: `msg-${++this.messageIdCounter}`,
      Body: input.MessageBody,
      seq: this.messageIdCounter,
      availableAt: nowSeconds() + Math.max(0, Number(input.DelaySeconds ?? 0)),
      visibleAt: 0,
      receiveCount: 0,
      ...(fifo ? { MessageGroupId: String(input.MessageGroupId) } : {}),
      ...(fifo && input.MessageDeduplicationId ? { MessageDeduplicationId: String(input.MessageDeduplicationId) } : {}),
    };

    if (fifo) {
      queue.dedup.set(String(input.MessageDeduplicationId), { at: nowSeconds(), messageId: message.MessageId });
    }

    queue.messages.push(message);

    return { MessageId: message.MessageId };
  }

  async receiveMessage(input: Record<string, any>): Promise<{ Messages: SqsMessageLike[] }> {
    this.requests.receiveMessage.push(input);
    this.next('receiveMessage');

    const queue = this.requireQueue(input.QueueUrl);
    const now = nowSeconds();

    if (this.receiveEmptyOnce.has(queue.url)) {
      this.receiveEmptyOnce.delete(queue.url);

      return { Messages: [] };
    }

    const due = queue.messages
      .filter((message) => message.availableAt <= now && message.visibleAt <= now)
      .sort((a, b) => a.seq - b.seq);

    if (due.length === 0) {
      return { Messages: [] };
    }

    // FIFO: a receive serves at most one group, oldest group first
    const candidates = queue.url.endsWith('.fifo')
      ? due.filter((message) => message.MessageGroupId === due[0].MessageGroupId)
      : due;

    const count = Math.max(1, Number(input.MaxNumberOfMessages ?? 1));
    const visibilityTimeout = Number(input.VisibilityTimeout ?? queue.visibilityTimeout);

    return {
      Messages: candidates.slice(0, count).map((message) => {
        message.receiveCount += 1;
        message.visibleAt = now + visibilityTimeout;

        const handle = `rh-${message.MessageId}-${++this.handleCounter}`;
        queue.handles.set(handle, message);

        return {
          MessageId: message.MessageId,
          ReceiptHandle: handle,
          Body: message.Body,
          Attributes: { ApproximateReceiveCount: String(message.receiveCount) },
        };
      }),
    };
  }

  async deleteMessage(input: Record<string, any>): Promise<Record<string, never>> {
    this.requests.deleteMessage.push(input);
    this.next('deleteMessage');

    const queue = this.requireQueue(input.QueueUrl);
    const message = queue.handles.get(input.ReceiptHandle);

    if (!message) {
      throw awsSqsError('ReceiptHandleIsInvalid', 'The input receipt handle is invalid.');
    }

    queue.messages = queue.messages.filter((entry) => entry !== message);
    queue.handles.delete(input.ReceiptHandle);

    return {};
  }

  async changeMessageVisibility(input: Record<string, any>): Promise<Record<string, never>> {
    this.requests.changeMessageVisibility.push(input);
    this.next('changeMessageVisibility');

    const queue = this.requireQueue(input.QueueUrl);
    const message = queue.handles.get(input.ReceiptHandle);

    if (!message) {
      throw awsSqsError('ReceiptHandleIsInvalid', 'The input receipt handle is invalid.');
    }

    // A timeout of 0 makes the message visible immediately again
    message.visibleAt = nowSeconds() + Math.max(0, Number(input.VisibilityTimeout ?? 0));

    return {};
  }

  async getQueueAttributes(input: Record<string, any>): Promise<{ Attributes: Record<string, string> }> {
    this.requests.getQueueAttributes.push(input);
    this.next('getQueueAttributes');

    const queue = this.requireQueue(input.QueueUrl);
    const now = nowSeconds();

    const available = queue.messages.filter((m) => m.availableAt <= now && m.visibleAt <= now).length;
    const delayed = queue.messages.filter((m) => m.availableAt > now).length;
    const notVisible = queue.messages.filter((m) => m.availableAt <= now && m.visibleAt > now).length;

    return {
      Attributes: {
        ApproximateNumberOfMessages: String(available),
        ApproximateNumberOfMessagesDelayed: String(delayed),
        ApproximateNumberOfMessagesNotVisible: String(notVisible),
        VisibilityTimeout: String(queue.visibilityTimeout),
      },
    };
  }

  async purgeQueue(input: Record<string, any>): Promise<Record<string, never>> {
    this.requests.purgeQueue.push(input);
    this.next('purgeQueue');

    const queue = this.requireQueue(input.QueueUrl);

    queue.messages = [];
    queue.handles.clear();
    queue.dedup.clear();

    return {};
  }
}
