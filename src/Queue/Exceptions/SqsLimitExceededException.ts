/**
 * SqsLimitExceededException
 *
 * Raised when an operation would violate a hard Amazon SQS service limit
 * (per-message delay, visibility timeout, message body size, retention
 * window, or a FIFO constraint SQS cannot satisfy). The driver throws
 * this locally before sending a doomed request, and maps the equivalent
 * provider-side rejections (oversized bodies, FIFO DelaySeconds errors)
 * onto it, so applications always get one actionable error naming the
 * limit that was exceeded instead of an opaque AWS InvalidArgument.
 */

/** Which SQS limit was violated; handy for programmatic handling */
export type SqsLimitName = 'delay' | 'visibility-timeout' | 'payload-size' | 'retention' | 'fifo-delay' | 'fifo-label';

export class SqsLimitExceededException extends Error {
  public readonly limit: SqsLimitName;
  /** Queue URL the rejected operation targeted, when one was resolved */
  public readonly queue: string | null;

  constructor(message: string, limit: SqsLimitName, queue?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SqsLimitExceededException';
    this.limit = limit;
    this.queue = queue ?? null;
  }
}
