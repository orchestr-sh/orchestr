/**
 * SqsQueueException
 *
 * Framework-level exception for SQS driver failures. Provider errors
 * (missing queue, credential problems, throttling, transport failures)
 * surface through this base class or one of its named subclasses instead
 * of leaking AWS-SDK exception shapes into application code. The original
 * provider error always stays on `cause` for debugging, while the message
 * carries the operation, the affected queue URL and a credential-redacted
 * summary - secret material or signed-URL queries echoed by AWS never
 * reach logs, and the driver never includes message bodies (which may
 * hold application secrets) in errors either.
 */

import { redactCredentialMaterial } from '@/Filesystem/S3OperationFailedException';

export class SqsQueueException extends Error {
  /** SQS operation name, e.g. 'SendMessage' */
  public readonly operation: string;
  /** Queue URL the operation targeted */
  public readonly queue: string;
  /** Provider error code when the response carried one */
  public readonly code: string | null;
  /** HTTP status when the response carried one */
  public readonly statusCode: number | null;

  constructor(operation: string, queue: string, error: unknown, message?: string) {
    const detail = error instanceof Error ? error.message : error !== undefined && error !== null ? String(error) : '';

    super(
      message ??
        `The SQS ${operation} request for queue [${queue}] failed${detail ? `: ${redactCredentialMaterial(detail)}` : ''}`,
      error !== undefined ? { cause: error } : undefined
    );

    this.name = 'SqsQueueException';
    this.operation = operation;
    this.queue = queue;
    this.code = providerCode(error) ?? null;
    this.statusCode = providerStatus(error) ?? null;
  }
}

/**
 * Provider error code from the shapes AWS SDK v3 surfaces (Error.name,
 * Code, __type)
 */
export function providerCode(error: unknown): string | undefined {
  const candidate = error as { name?: string; Code?: string; __type?: string } | null;

  return candidate?.Code ?? candidate?.__type ?? candidate?.name ?? undefined;
}

export function providerStatus(error: unknown): number | undefined {
  const candidate = error as { $metadata?: { httpStatusCode?: number }; statusCode?: number } | null;
  const status = candidate?.$metadata?.httpStatusCode ?? candidate?.statusCode;

  return typeof status === 'number' && status > 0 ? status : undefined;
}
