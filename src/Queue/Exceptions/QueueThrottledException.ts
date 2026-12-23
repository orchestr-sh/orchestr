/**
 * QueueThrottledException
 *
 * Raised when SQS sheds load for the request (RequestThrottled,
 * QueueThrottledException, general AWS throttling, or a 503). The
 * operation is safe to retry - the error says so explicitly and carries
 * the provider code so applications can back off programmatically.
 */

import { SqsQueueException } from './SqsQueueException';

export class QueueThrottledException extends SqsQueueException {
  constructor(operation: string, queue: string, error?: unknown) {
    super(
      operation,
      queue,
      error,
      `The SQS ${operation} request for queue [${queue}] was throttled by AWS. No message was lost: retry the ` +
        `operation with backoff, or lower the dispatch/consumption rate for this queue.`
    );
    this.name = 'QueueThrottledException';
  }
}
