/**
 * QueueCredentialsException
 *
 * Raised when AWS rejects the connection's credentials (unknown key,
 * signature mismatch, expired token, missing credential chain). The
 * message never repeats credential material - provider echoes are
 * redacted by the base class - and points at the configuration to fix.
 */

import { SqsQueueException } from './SqsQueueException';

export class QueueCredentialsException extends SqsQueueException {
  constructor(operation: string, queue: string, error?: unknown) {
    super(
      operation,
      queue,
      error,
      `The SQS ${operation} request for queue [${queue}] was rejected by AWS authentication. Check that the ` +
        `connection's 'key', 'secret' and 'token' (or the ambient credential chain) are configured correctly.`
    );
    this.name = 'QueueCredentialsException';
  }
}
