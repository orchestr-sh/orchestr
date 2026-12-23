/**
 * CacheConnectionException
 *
 * Framework-level exception for remote cache store failures. Drivers that
 * talk to a server (memcached, dynamodb) use it to surface transport and
 * provider errors - connection refused, timeouts, auth failures, throttling
 * - instead of leaking client-specific exception classes into application
 * code or, worse, swallowing them as cache misses. The original error is
 * always preserved on `cause`, mirroring the way Laravel's cache layer
 * exposes `ConnectionException` details through `getPrevious()`.
 */
export class CacheConnectionException extends Error {
  /** Cache driver the failure came from, e.g. 'memcached' */
  public readonly driver: string;
  /** Driver operation that failed, e.g. 'set' or 'PutItem' */
  public readonly operation: string;
  /** Server/provider result code when one was reported */
  public readonly code: string | null;

  constructor(driver: string, operation: string, error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);

    super(`The ${driver} cache ${operation} operation failed: ${detail}`, { cause: error });

    this.name = 'CacheConnectionException';
    this.driver = driver;
    this.operation = operation;
    this.code = providerCode(error) ?? null;
  }
}

/**
 * Provider error code from the shapes clients surface (Error.name, AWS SDK
 * Code/__type, or a libmemcached-style result message)
 */
function providerCode(error: unknown): string | undefined {
  const candidate = error as { name?: string; Code?: string; __type?: string } | null;

  return candidate?.Code ?? candidate?.__type ?? candidate?.name ?? undefined;
}
