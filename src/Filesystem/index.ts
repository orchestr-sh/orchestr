/**
 * Filesystem Module
 *
 * Laravel-compatible storage: a Disk contract over pluggable driver
 * adapters, the local adapter (path-traversal protection plus atomic
 * writes), a null adapter, the S3-compatible cloud adapter on the optional
 * AWS SDK v3 peer dependencies (MinIO, Cloudflare R2 and Amazon S3), the
 * FilesystemManager with local/public/null/s3 disks, the Storage facade's
 * container binding and the filesystem service provider.
 */

// Core
export { FilesystemManager, FILESYSTEM_DEFAULTS } from './FilesystemManager';
export type { DiskConfig, FilesystemConfig, FilesystemDriverFactory } from './FilesystemManager';
export { FilesystemDisk } from './FilesystemDisk';
export { FilesystemServiceProvider } from './FilesystemServiceProvider';

// Adapters
export { LocalFilesystemAdapter } from './LocalFilesystemAdapter';
export type { LocalAdapterConfig } from './LocalFilesystemAdapter';
export { NullFilesystemAdapter } from './NullFilesystemAdapter';
export { S3FilesystemAdapter, loadAwsS3Packages } from './S3FilesystemAdapter';
export type {
  AwsS3Packages,
  AwsS3PackagesLoader,
  S3AdapterConfig,
  S3ClientLike,
  S3CommandLike,
  S3Credentials,
  S3SignedUrlFn,
  S3Visibility,
} from './S3FilesystemAdapter';

// Contracts
export type { Disk, Uploadable } from './Contracts/Disk';
export type { FileContents, FilesystemAdapter, FileStreamResult, WriteOptions } from './Contracts/FilesystemAdapter';

// Exceptions
export { FileNotFoundException } from './FileNotFoundException';
export { MissingS3DependencyException, AWS_S3_PACKAGES } from './MissingS3DependencyException';
export { PathTraversalException } from './PathTraversalException';
export { S3OperationFailedException } from './S3OperationFailedException';
