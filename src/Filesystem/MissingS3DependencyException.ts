/**
 * MissingS3DependencyException
 *
 * Thrown when the s3 disk needs the optional AWS SDK v3 peer dependencies
 * and they are not installed. Resolution stays lazy, so an application that
 * never touches the s3 disk never hits it; one that does gets a single
 * actionable install message instead of a module-resolution stack trace.
 */

/** The AWS SDK v3 packages the s3 driver needs */
export const AWS_S3_PACKAGES = ['@aws-sdk/client-s3', '@aws-sdk/s3-request-presigner'];

export class MissingS3DependencyException extends Error {
  constructor(detail?: string, options?: ErrorOptions) {
    super(
      `The s3 filesystem driver requires the optional AWS SDK v3 packages ${AWS_S3_PACKAGES.map(
        (pkg) => `'${pkg}'`
      ).join(' and ')}, which are not installed. ` +
        `Install them with \`npm install ${AWS_S3_PACKAGES.join(' ')}\`.` +
        (detail ? ` ${detail}` : ''),
      options
    );
    this.name = 'MissingS3DependencyException';
  }
}
