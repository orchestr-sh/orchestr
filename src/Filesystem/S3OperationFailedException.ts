/**
 * S3OperationFailedException
 *
 * Thrown when an S3-compatible provider refuses or fails a request (access
 * denied, invalid credentials, throttling, network errors). It is the cloud
 * counterpart of the local driver's false-returning failures: the original
 * provider error stays on `cause` for debugging, while the message carries
 * the operation, the affected path and a credential-redacted summary -
 * secret material appearing in provider messages never leaks into logs.
 */
export class S3OperationFailedException extends Error {
  /** S3 operation name, e.g. 'PutObject' */
  public readonly operation: string;
  /** Object key (or prefix) the operation targeted */
  public readonly path: string | null;
  /** Provider error code when the response carried one */
  public readonly code: string | null;
  /** HTTP status when the response carried one */
  public readonly statusCode: number | null;

  constructor(operation: string, path: string | null, error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);

    super(`The S3 ${operation} operation${path ? ` for [${path}]` : ''} failed: ${redactCredentialMaterial(detail)}`, {
      cause: error,
    });

    this.name = 'S3OperationFailedException';
    this.operation = operation;
    this.path = path;
    this.code = providerCode(error) ?? null;
    this.statusCode = providerStatus(error) ?? null;
  }
}

/**
 * Provider error code from the shapes AWS SDK v3 throws (name, Code,
 * __type)
 */
function providerCode(error: unknown): string | undefined {
  const candidate = error as { name?: string; Code?: string; __type?: string } | null;

  return candidate?.Code ?? candidate?.name ?? undefined;
}

function providerStatus(error: unknown): number | undefined {
  const candidate = error as { $metadata?: { httpStatusCode?: number }; statusCode?: number } | null;
  const status = candidate?.$metadata?.httpStatusCode ?? candidate?.statusCode;

  return typeof status === 'number' && status > 0 ? status : undefined;
}

/**
 * Replace anything that looks like credentials or a signed-URL query with
 * a placeholder so provider echoes never reach logs, and keep messages to
 * a sane length
 */
export function redactCredentialMaterial(message: string): string {
  let redacted = String(message ?? '');

  // Signed query strings (X-Amz-Credential, X-Amz-Signature, ...) and any
  // credential-shaped key/value pairs
  redacted = redacted.replace(/https?:\/\/\S+/gi, (url) => url.replace(/\?.*$/, '?<redacted>'));
  redacted = redacted.replace(
    /((?:x-amz-|aws[-_])?(?:credential|secret(?:[-_]?access[-_]?key)?|access[-_]?key(?:[-_]?id)?|session[-_]?token|token|signature)["']?\s*[=:]\s*)["']?[^\s,"'&]+["']?/gi,
    '$1<redacted>'
  );

  return redacted.length > 500 ? `${redacted.slice(0, 500)}...` : redacted;
}
