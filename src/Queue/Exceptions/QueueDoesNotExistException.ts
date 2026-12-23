/**
 * QueueDoesNotExistException
 *
 * Raised when SQS reports the target queue URL as unknown (typo'd name,
 * queue deleted, or the wrong AWS region/endpoint). Mirrors the
 * actionable re-throw Laravel's SqsQueue performs on the AWS SDK's
 * QueueDoesNotExist / AWS.SimpleQueueService.NonExistentQueue errors.
 */

import { SqsQueueException } from './SqsQueueException';

export class QueueDoesNotExistException extends SqsQueueException {
  constructor(operation: string, queue: string, error?: unknown) {
    super(
      operation,
      queue,
      error,
      `The SQS queue [${queue}] does not exist. Verify that you have not typo'd the queue name, that the queue ` +
        `has been created, and that you are using the correct AWS region and endpoint.`
    );
    this.name = 'QueueDoesNotExistException';
  }
}
