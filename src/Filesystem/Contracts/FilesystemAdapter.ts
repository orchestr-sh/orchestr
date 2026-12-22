/**
 * FilesystemAdapter Contract
 *
 * The low-level interface every storage driver implements. Disks delegate
 * their operations here, so new drivers (S3, GCS, ...) can be registered on
 * the FilesystemManager without editing any caller (OCP).
 *
 * Mirrors Laravel's Illuminate\Contracts\Filesystem\Filesystem as consumed
 * by the FilesystemManager's driver factories. Core operations are
 * mandatory; cloud-only conveniences (streams, MIME detection, checksums)
 * are optional capabilities the disk probes for, mirroring how Laravel
 * treats temporaryUrl(): absent members are rejected with clear errors
 * instead of silently no-oping.
 */

import type { Readable } from 'stream';

/**
 * Optional per-operation write options; drivers that understand them
 * (visibility, metadata) may consume them, local drivers ignore what they
 * do not support.
 */
export type WriteOptions = Record<string, any>;

/**
 * Everything an adapter accepts as file contents: literal text, raw bytes
 * or a readable stream of them.
 */
export type FileContents = string | Buffer | Readable;

/**
 * A streaming read: the file's bytes as a Node readable stream plus the
 * media type when the driver can determine one.
 * Laravel: FilesystemAdapter::readStream() returns [$stream, $mimeType]
 */
export interface FileStreamResult {
  stream: Readable;
  mimeType: string | null;
}

export interface FilesystemAdapter {
  /**
   * Read a file's raw contents, or null when it does not exist
   */
  get(path: string): Promise<Buffer | null>;

  /**
   * Write a file, creating parent directories as needed; drivers that
   * understand options (visibility, provider metadata) consume them
   */
  put(path: string, contents: FileContents, options?: WriteOptions): Promise<boolean>;

  /**
   * Determine whether a file exists
   */
  exists(path: string): Promise<boolean>;

  /**
   * Delete a file
   */
  delete(path: string): Promise<boolean>;

  /**
   * Copy a file within the disk
   */
  copy(source: string, destination: string): Promise<boolean>;

  /**
   * Move (rename) a file within the disk
   */
  move(source: string, destination: string): Promise<boolean>;

  /**
   * File size in bytes; throws FileNotFoundException when missing
   */
  size(path: string): Promise<number>;

  /**
   * Last modification time as a unix timestamp in seconds; throws
   * FileNotFoundException when missing
   */
  lastModified(path: string): Promise<number>;

  /**
   * Files inside a directory; recursive walks nested directories and
   * returns disk-relative slash paths
   */
  listFiles(directory: string, recursive: boolean): Promise<string[]>;

  /**
   * Directories inside a directory; recursive walks nested directories and
   * returns disk-relative slash paths
   */
  listDirectories(directory: string, recursive: boolean): Promise<string[]>;

  /**
   * Create a directory (including missing parents)
   */
  makeDirectory(directory: string): Promise<boolean>;

  /**
   * Delete a directory and everything below it
   */
  deleteDirectory(directory: string): Promise<boolean>;

  /**
   * The public URL for a stored path; throws when the driver has no URL
   * configured
   */
  url(path: string): string;

  /**
   * The adapter's local representation of a path (e.g. the full filesystem
   * path for local drivers)
   */
  path(path: string): string;

  /**
   * A time-limited URL for a path. Drivers without signed-URL support omit
   * this member entirely; the disk then rejects the call.
   * Laravel: FilesystemAdapter::temporaryUrl()
   */
  temporaryUrl?(path: string, expiration: Date | number, options?: WriteOptions): string | Promise<string>;

  /**
   * Determine whether a file is missing. Drivers omit this when the disk
   * cannot answer it more cheaply than inverting exists().
   * Laravel: FilesystemAdapter::missing()
   */
  missing?(path: string): Promise<boolean>;

  /**
   * The file's media type, or null when the driver cannot determine one;
   * throws FileNotFoundException when the file does not exist
   * Laravel: FilesystemAdapter::mimeType()
   */
  mimeType?(path: string): Promise<string | null>;

  /**
   * Open the file for streaming reads; throws FileNotFoundException when
   * missing
   * Laravel: FilesystemAdapter::readStream()
   */
  readStream?(path: string): Promise<FileStreamResult>;

  /**
   * Write a file from a readable stream, closing it on completion
   * Laravel: FilesystemAdapter::writeStream()
   */
  writeStream?(path: string, stream: Readable, options?: WriteOptions): Promise<boolean>;

  /**
   * Append contents to a file, creating it when missing
   * Laravel: FilesystemAdapter::append()
   */
  append?(path: string, contents: FileContents, options?: WriteOptions): Promise<boolean>;

  /**
   * Prepend contents to a file, creating it when missing
   * Laravel: FilesystemAdapter::prepend()
   */
  prepend?(path: string, contents: FileContents, options?: WriteOptions): Promise<boolean>;

  /**
   * The stored file's checksum (provider checksum metadata, else an ETag),
   * or null when the driver has none; throws FileNotFoundException when
   * missing
   * Laravel: FilesystemAdapter::checksum()
   */
  checksum?(path: string): Promise<string | null>;
}
