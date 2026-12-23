/**
 * MissingSqsDependencyException
 *
 * Thrown when the sqs queue driver needs a live client and the optional
 * AWS SDK v3 SQS package is not installed. Like the other optional peers
 * of this package (ioredis, the S3/DynamoDB SDKs), resolution stays
 * lazy: an application that never touches an sqs connection never hits
 * it, and one that does gets a single actionable install message instead
 * of a module-resolution stack trace. Injecting a client (or a
 * `clientFactory`) through the connection config bypasses the package
 * entirely, which is what the driver's test doubles rely on.
 */

/** The optional package the sqs driver lazily loads */
export const SQS_PACKAGE = '@aws-sdk/client-sqs';

export class MissingSqsDependencyException extends Error {
  constructor(detail?: string, options?: ErrorOptions) {
    super(
      `The sqs queue driver requires the optional AWS SDK v3 package '${SQS_PACKAGE}', which is not ` +
        `installed. Install it with \`npm install ${SQS_PACKAGE}\`, or inject an SqsClientLike through ` +
        `the connection's 'client' (or 'clientFactory') configuration option.` +
        (detail ? ` ${detail}` : ''),
      options
    );
    this.name = 'MissingSqsDependencyException';
  }
}
