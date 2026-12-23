/**
 * MissingDynamoDbDependencyException
 *
 * Thrown when the dynamodb cache driver needs a live client and the
 * optional AWS SDK v3 DynamoDB package is not installed. Like the other
 * optional peers of this package (ioredis, memjs, the S3 SDK), resolution
 * stays lazy: an application that never touches a dynamodb store never
 * hits it, and one that does gets a single actionable install message
 * instead of a module-resolution stack trace. Injecting a client (or a
 * `clientFactory`) through the store config bypasses the package entirely.
 */

/** The optional package the dynamodb driver lazily loads */
export const DYNAMODB_PACKAGE = '@aws-sdk/client-dynamodb';

export class MissingDynamoDbDependencyException extends Error {
  constructor(detail?: string, options?: ErrorOptions) {
    super(
      `The dynamodb cache driver requires the optional AWS SDK v3 package '${DYNAMODB_PACKAGE}', which is not ` +
        `installed. Install it with \`npm install ${DYNAMODB_PACKAGE}\`, or inject a DynamoDbClientLike through ` +
        `the store's 'client' configuration option.` +
        (detail ? ` ${detail}` : ''),
      options
    );
    this.name = 'MissingDynamoDbDependencyException';
  }
}
