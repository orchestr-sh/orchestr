/**
 * RedisException
 *
 * Base error for everything the shared Redis subsystem rejects: a missing
 * optional dependency, an unsupported client driver, an unconfigured
 * connection, or a command the underlying client cannot run.
 *
 * Mirrors the error surface of Laravel's Illuminate\Redis (which throws
 * InvalidArgumentException / RuntimeException from RedisManager).
 */

export class RedisException extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = new.target.name;

    if (options && 'cause' in options) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}
