/**
 * S3FilesystemAdapter
 *
 * A cloud disk backed by S3-compatible object storage - Amazon S3, MinIO,
 * Cloudflare R2 and friends - through AWS SDK v3. Like the other optional
 * peers of this package (ioredis, sharp), the SDK modules are kept in
 * variables and resolved lazily the first time a request has to run: an
 * application that never touches the s3 disk never imports them, and one
 * that does gets a single actionable MissingS3DependencyException naming
 * the `npm install` to run instead of a module-resolution stack trace.
 *
 * Every path goes through the shared key normalisation so traversal
 * attempts reject exactly like the local disk, and the configured `root`
 * acts as the key prefix for objects, listings and URLs alike. Provider
 * failures surface as S3OperationFailedException with credential-redacted
 * messages; missing objects surface as FileNotFoundException on the
 * operations the contract says throw (size, lastModified, mimeType,
 * checksum, readStream) and as null/false elsewhere.
 *
 * Mirrors Laravel's Illuminate\Filesystem\AwsS3V3Adapter and the S3 parts
 * of Illuminate\Filesystem\FilesystemAdapter; the request shaping that
 * Flysystem's AwsS3V3Adapter does lives here, so the manager only ever
 * selects drivers.
 *
 * @example
 * ```typescript
 * const adapter = new S3FilesystemAdapter({
 *   key: process.env.AWS_ACCESS_KEY_ID,
 *   secret: process.env.AWS_SECRET_ACCESS_KEY,
 *   region: 'auto',
 *   bucket: 'media',
 *   endpoint: 'https://account.r2.cloudflarestorage.com',
 *   root: 'uploads',
 *   visibility: 'private',
 * });
 *
 * await adapter.put('avatars/photo.png', buffer);
 * adapter.url('avatars/photo.png');
 * await adapter.temporaryUrl('avatars/photo.png', 3600);
 * ```
 */

import { Readable } from 'stream';
import { guessMimeType } from '@/Support/Mimes';
import type { FileContents, FileStreamResult, FilesystemAdapter, WriteOptions } from './Contracts/FilesystemAdapter';
import { FileNotFoundException } from './FileNotFoundException';
import { MissingS3DependencyException } from './MissingS3DependencyException';
import { PathTraversalException } from './PathTraversalException';
import { S3OperationFailedException } from './S3OperationFailedException';
import { contentsToBuffer, bodyToBuffer, toNodeReadable } from './Support/contents';
import { assertSafeKey, encodeObjectKey } from './Support/keys';

/**
 * The S3-compatible shapes AWS SDK v3 exposes, declared structurally so the
 * optional peer dependency is never needed for type-checking and tests can
 * inject fakes with identical shapes.
 */
export interface S3CommandLike {
  readonly input: Record<string, any>;
}

export interface S3ClientLike {
  send(command: S3CommandLike): Promise<any>;
  destroy?(): void;
}

export type S3CommandConstructor = new (input: Record<string, any>) => S3CommandLike;

export type S3SignedUrlFn = (
  client: S3ClientLike,
  command: S3CommandLike,
  options?: { expiresIn?: number }
) => Promise<string>;

/**
 * The pieces of the AWS SDK v3 pair the adapter consumes
 */
export interface AwsS3Packages {
  S3Client: new (config: Record<string, any>) => S3ClientLike;
  CopyObjectCommand: S3CommandConstructor;
  DeleteObjectCommand: S3CommandConstructor;
  DeleteObjectsCommand: S3CommandConstructor;
  GetObjectCommand: S3CommandConstructor;
  HeadObjectCommand: S3CommandConstructor;
  ListObjectsV2Command: S3CommandConstructor;
  PutObjectCommand: S3CommandConstructor;
  getSignedUrl: S3SignedUrlFn;
}

export type AwsS3PackagesLoader = () => Promise<AwsS3Packages>;

/** Module names live in variables so bundlers keep the SDK optional */
const CLIENT_S3_MODULE = '@aws-sdk/client-s3';
const REQUEST_PRESIGNER_MODULE = '@aws-sdk/s3-request-presigner';

/** Maximal keys per DeleteObjects request (the service limit) */
const DELETE_BATCH_SIZE = 1000;

/**
 * Lazily import the optional AWS SDK v3 peer dependencies; both are needed
 * together, so a missing install produces one actionable error.
 */
export const loadAwsS3Packages: AwsS3PackagesLoader = async () => {
  let clientModule: any;
  let presignerModule: any;

  try {
    [clientModule, presignerModule] = await Promise.all([import(CLIENT_S3_MODULE), import(REQUEST_PRESIGNER_MODULE)]);
  } catch (error) {
    throw new MissingS3DependencyException(undefined, { cause: error });
  }

  const pick =
    (module: any) =>
    (name: string): unknown =>
      module?.[name] ?? module?.default?.[name];
  const pickClient = pick(clientModule);
  const pickPresigner = pick(presignerModule);

  const packages: AwsS3Packages = {
    S3Client: pickClient('S3Client') as AwsS3Packages['S3Client'],
    CopyObjectCommand: pickClient('CopyObjectCommand') as S3CommandConstructor,
    DeleteObjectCommand: pickClient('DeleteObjectCommand') as S3CommandConstructor,
    DeleteObjectsCommand: pickClient('DeleteObjectsCommand') as S3CommandConstructor,
    GetObjectCommand: pickClient('GetObjectCommand') as S3CommandConstructor,
    HeadObjectCommand: pickClient('HeadObjectCommand') as S3CommandConstructor,
    ListObjectsV2Command: pickClient('ListObjectsV2Command') as S3CommandConstructor,
    PutObjectCommand: pickClient('PutObjectCommand') as S3CommandConstructor,
    getSignedUrl: pickPresigner('getSignedUrl') as S3SignedUrlFn,
  };

  for (const [name, value] of Object.entries(packages)) {
    if (typeof value !== 'function') {
      throw new MissingS3DependencyException(
        `The installed AWS SDK packages do not export a usable ${name}.`,
        undefined
      );
    }
  }

  return packages;
};

/**
 * Object visibility values, mirroring Laravel's filesystem visibility names
 */
export type S3Visibility = 'public' | 'private';

/**
 * Static credentials in either the Laravel config shape (key/secret/token)
 * or the AWS SDK shape; a provider function is passed to the client as-is
 */
export type S3Credentials =
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { key: string; secret: string; token?: string }
  | Record<string, any>
  | (() => any);

/**
 * The s3 disk configuration as it appears in config/filesystems.php
 * (camelCase; the Laravel snake_case use_path_style_endpoint alias is also
 * honoured). Secret material is consumed by the SDK client only and is
 * never interpolated into messages.
 */
export interface S3AdapterConfig {
  /** Target bucket (required) */
  bucket: string;
  /** AWS region; defaults to us-east-1, the convention for MinIO-style endpoints */
  region?: string;
  /** Custom endpoint for S3-compatible services (MinIO, R2, Spaces, ...) */
  endpoint?: string;
  /** Key prefix every object lives under; the cloud counterpart of root */
  root?: string;
  /** Access key id (Laravel's `key`) */
  key?: string;
  /** Secret access key (Laravel's `secret`); never logged */
  secret?: string;
  /** Optional session token for temporary credentials */
  token?: string;
  /** Credentials object or provider, overriding key/secret/token */
  credentials?: S3Credentials;
  /** SDK API version placeholder, accepted for Laravel config parity */
  version?: string;
  /** Address the bucket through the endpoint path instead of the hostname */
  usePathStyleEndpoint?: boolean;
  /** Laravel's snake_case alias for usePathStyleEndpoint */
  use_path_style_endpoint?: boolean;
  /** Public URL base for url(); the bucket endpoint is derived when unset */
  url?: string | null;
  /** Origin used for temporary URLs instead of the signed one */
  temporaryUrl?: string | null;
  /** Default visibility for writes; 'public' like Laravel's cloud disks */
  visibility?: S3Visibility;
  /** Extra request options merged into every command input */
  options?: Record<string, any>;
}

export class S3FilesystemAdapter implements FilesystemAdapter {
  protected readonly config: S3AdapterConfig;
  protected readonly bucket: string;
  protected readonly root: string;
  protected readonly urlPrefix: string | null;
  protected readonly temporaryUrlBase: string | null;
  protected readonly defaultVisibility: S3Visibility;
  protected readonly pathStyle: boolean;
  protected readonly diskName: string | null;

  /** Test seam: the SDK pair, or a loader for it, resolved on first use */
  protected readonly loader: AwsS3PackagesLoader;

  protected packagesPromise: Promise<AwsS3Packages> | null = null;
  protected clientInstance: S3ClientLike | null = null;

  constructor(config: S3AdapterConfig, packages?: AwsS3Packages | AwsS3PackagesLoader, diskName: string | null = null) {
    if (!config || !config.bucket) {
      throw new Error(
        `The s3 disk${diskName ? ` [${diskName}]` : ''} requires a "bucket" configuration option. ` +
          'Set it in the filesystems.disks entry (e.g. bucket: "my-bucket").'
      );
    }

    this.config = config;
    this.diskName = diskName;
    this.bucket = config.bucket;
    this.root = assertSafeKey(config.root ?? '').replace(/\/+$/, '');
    this.urlPrefix = config.url ? String(config.url).replace(/\/+$/, '') : null;
    this.temporaryUrlBase = config.temporaryUrl ? String(config.temporaryUrl).replace(/\/+$/, '') : null;
    this.defaultVisibility = this.resolveVisibility(config.visibility ?? 'public');
    this.pathStyle = Boolean(config.usePathStyleEndpoint ?? config.use_path_style_endpoint ?? false);

    if (typeof packages === 'function') {
      this.loader = packages as AwsS3PackagesLoader;
    } else if (packages) {
      const bundle = packages as AwsS3Packages;
      this.loader = async () => bundle;
    } else {
      this.loader = loadAwsS3Packages;
    }
  }

  async get(filePath: string): Promise<Buffer | null> {
    const key = this.prefixedKey(filePath);

    const response = await this.attempt(
      'GetObject',
      key,
      (client, packages) =>
        client.send(new packages.GetObjectCommand({ ...this.commandOptions(), Bucket: this.bucket, Key: key })),
      'null'
    );

    return response === null ? null : await bodyToBuffer(response.Body);
  }

  /**
   * Write an object; contents may be a string, Buffer or readable stream.
   * `options.visibility` overrides the disk default, and any other option
   * lands in the PutObject input verbatim (ContentType, Metadata,
   * ServerSideEncryption, CacheControl, ...).
   */
  async put(filePath: string, contents: FileContents, options: WriteOptions = {}): Promise<boolean> {
    const key = this.prefixedKey(filePath);
    const { visibility, ...rest } = options;

    const input: Record<string, any> = {
      ...this.commandOptions(),
      ...rest,
      Bucket: this.bucket,
      Key: key,
      Body: contents,
    };

    const acl = this.aclFor(this.resolveVisibility(visibility));

    if (acl !== undefined && input.ACL === undefined) {
      input.ACL = acl;
    }

    if (input.ContentType === undefined) {
      input.ContentType = guessMimeType(key) ?? 'application/octet-stream';
    }

    await this.attempt('PutObject', key, (client, packages) => client.send(new packages.PutObjectCommand(input)));

    return true;
  }

  /**
   * True when an object exists at the key or a directory marker object
   * does; implicit (prefix-only) directories report false, matching the
   * Flysystem S3 behaviour Laravel ships.
   */
  async exists(filePath: string): Promise<boolean> {
    const key = this.prefixedKey(filePath);

    if ((await this.head(key, 'null')) !== null) {
      return true;
    }

    return (await this.head(`${key}/`, 'null')) !== null;
  }

  async missing(filePath: string): Promise<boolean> {
    return !(await this.exists(filePath));
  }

  /**
   * Delete an object. S3 deletes are idempotent: deleting a missing key
   * still succeeds, unlike the local disk.
   */
  async delete(filePath: string): Promise<boolean> {
    const key = this.prefixedKey(filePath);

    await this.attempt('DeleteObject', key, (client, packages) =>
      client.send(new packages.DeleteObjectCommand({ ...this.commandOptions(), Bucket: this.bucket, Key: key }))
    );

    return true;
  }

  /**
   * Server-side CopyObject; false when the source object is missing, with
   * provider failures thrown as actionable errors.
   */
  async copy(source: string, destination: string): Promise<boolean> {
    const sourceKey = this.prefixedKey(source);
    const destinationKey = this.prefixedKey(destination);

    try {
      await this.attempt('CopyObject', sourceKey, (client, packages) =>
        client.send(
          new packages.CopyObjectCommand({
            ...this.commandOptions(),
            Bucket: this.bucket,
            Key: destinationKey,
            CopySource: `${this.bucket}/${encodeObjectKey(sourceKey)}`,
          })
        )
      );

      return true;
    } catch (error) {
      if (error instanceof FileNotFoundException) {
        return false;
      }

      throw error;
    }
  }

  /**
   * Copy then delete - the object-storage counterpart of a rename
   */
  async move(source: string, destination: string): Promise<boolean> {
    if (!(await this.copy(source, destination))) {
      return false;
    }

    return this.delete(source);
  }

  async size(filePath: string): Promise<number> {
    const head = await this.head(this.prefixedKey(filePath));

    return Number(head.ContentLength ?? 0);
  }

  /**
   * The full object key for a disk-relative path, root prefix included
   */
  async lastModified(filePath: string): Promise<number> {
    const head = await this.head(this.prefixedKey(filePath));
    const value = head.LastModified;

    if (value instanceof Date) {
      return Math.floor(value.getTime() / 1000);
    }

    if (typeof value === 'number') {
      return Math.floor(value);
    }

    if (typeof value === 'string') {
      const parsed = Date.parse(value);

      if (!Number.isNaN(parsed)) {
        return Math.floor(parsed / 1000);
      }
    }

    throw new S3OperationFailedException(
      'HeadObject',
      this.prefixedKey(filePath),
      new Error('the provider response did not carry a LastModified timestamp')
    );
  }

  /**
   * The stored Content-Type, falling back to extension detection; throws
   * FileNotFoundException when the object is missing
   */
  async mimeType(filePath: string): Promise<string | null> {
    const key = this.prefixedKey(filePath);
    const head = await this.head(key);
    const contentType = typeof head.ContentType === 'string' && head.ContentType !== '' ? head.ContentType : null;

    return contentType ?? guessMimeType(key);
  }

  /**
   * Provider checksum metadata, else the ETag (MD5 for single-part
   * uploads, opaque for multipart ones)
   */
  async checksum(filePath: string): Promise<string | null> {
    const key = this.prefixedKey(filePath);
    const head = await this.head(key);
    const value =
      head.ChecksumCRC32C ?? head.ChecksumCRC32 ?? head.ChecksumSHA1 ?? head.ChecksumSHA256 ?? head.ETag ?? null;

    return typeof value === 'string' ? value.replace(/^"|"$/g, '') : null;
  }

  /**
   * Open the object for streaming reads; throws FileNotFoundException
   * when missing
   */
  async readStream(filePath: string): Promise<FileStreamResult> {
    const key = this.prefixedKey(filePath);

    const response = await this.attempt('GetObject', key, (client, packages) =>
      client.send(new packages.GetObjectCommand({ ...this.commandOptions(), Bucket: this.bucket, Key: key }))
    );

    const mimeType =
      typeof response?.ContentType === 'string' && response.ContentType !== ''
        ? response.ContentType
        : guessMimeType(key);

    return { stream: await toNodeReadable(response?.Body), mimeType: mimeType ?? null };
  }

  /**
   * Write straight from a readable stream (delegates to put)
   */
  async writeStream(filePath: string, stream: Readable, options: WriteOptions = {}): Promise<boolean> {
    return this.put(filePath, stream, options);
  }

  /**
   * Append to a file, creating it when missing. S3 has no native append,
   * so this is a read-modify-write and is not atomic against concurrent
   * writers; large hot files belong behind a queue or in a local disk.
   */
  async append(filePath: string, contents: FileContents, options?: WriteOptions): Promise<boolean> {
    const existing = (await this.get(filePath)) ?? Buffer.alloc(0);
    const payload = await contentsToBuffer(contents);

    return this.put(filePath, Buffer.concat([existing, payload]), options);
  }

  /**
   * Prepend to a file, creating it when missing; read-modify-write like
   * append()
   */
  async prepend(filePath: string, contents: FileContents, options?: WriteOptions): Promise<boolean> {
    const existing = (await this.get(filePath)) ?? Buffer.alloc(0);
    const payload = await contentsToBuffer(contents);

    return this.put(filePath, Buffer.concat([payload, existing]), options);
  }

  async listFiles(directory: string, recursive: boolean): Promise<string[]> {
    const prefix = this.prefixForDirectory(directory);
    const listing = await this.listing(prefix, recursive ? null : '/');

    return listing.files
      .map((key) => key.slice(prefix.length))
      .filter((path) => path !== '')
      .sort();
  }

  /**
   * Directories are implicit in S3: they are derived from CommonPrefixes
   * (shallow) or from every key's intermediate segments (recursive), plus
   * the zero-byte `dir/` marker objects makeDirectory leaves
   */
  async listDirectories(directory: string, recursive: boolean): Promise<string[]> {
    const prefix = this.prefixForDirectory(directory);
    const listing = await this.listing(prefix, recursive ? null : '/');

    const directories = new Set<string>();

    if (recursive) {
      for (const key of [...listing.files, ...listing.markers]) {
        const segments = key.slice(prefix.length).replace(/\/+$/, '').split('/');

        for (let depth = 1; depth < segments.length; depth += 1) {
          const ancestor = segments.slice(0, depth).join('/');

          if (ancestor !== '') {
            directories.add(ancestor);
          }
        }
      }
    } else {
      for (const group of [...listing.prefixes, ...listing.markers]) {
        const child = group.slice(prefix.length).replace(/\/+$/, '');

        if (child !== '') {
          directories.add(child);
        }
      }
    }

    // Shallowest first, the same ordering the local adapter produces
    return [...directories].sort((a, b) => a.length - b.length);
  }

  /**
   * S3 has no directories, so a marker object ('dir/') stands in for one
   */
  async makeDirectory(directory: string): Promise<boolean> {
    const prefix = this.prefixForDirectory(directory);

    if (prefix === '') {
      return true;
    }

    const input: Record<string, any> = {
      ...this.commandOptions(),
      Bucket: this.bucket,
      Key: prefix,
      Body: '',
      ContentType: 'application/x-directory',
    };

    const acl = this.aclFor(this.defaultVisibility);

    if (acl !== undefined) {
      input.ACL = acl;
    }

    await this.attempt('PutObject', prefix, (client, packages) => client.send(new packages.PutObjectCommand(input)));

    return true;
  }

  /**
   * Delete every key under the prefix in DeleteObjects batches; S3 reports
   * per-key failures in the response body rather than as thrown errors,
   * and any of those surface as an S3OperationFailedException
   */
  async deleteDirectory(directory: string): Promise<boolean> {
    const prefix = this.prefixForDirectory(directory);
    const listing = await this.listing(prefix, null);
    const keys = [...listing.files, ...listing.markers];

    for (let offset = 0; offset < keys.length; offset += DELETE_BATCH_SIZE) {
      const objects = keys.slice(offset, offset + DELETE_BATCH_SIZE).map((Key) => ({ Key }));

      const response = await this.attempt('DeleteObjects', prefix, (client, packages) =>
        client.send(
          new packages.DeleteObjectsCommand({
            ...this.commandOptions(),
            Bucket: this.bucket,
            Delete: { Objects: objects, Quiet: true },
          })
        )
      );

      const errors = response?.Errors ?? [];

      if (errors.length > 0) {
        throw new S3OperationFailedException(
          'DeleteObjects',
          prefix,
          new Error(
            `the provider refused ${errors.length} of ${objects.length} key(s); first code: ${errors[0]?.Code ?? 'Unknown'}`
          )
        );
      }
    }

    return true;
  }

  /**
   * The public object URL: the configured url base, or one derived from
   * endpoint/bucket/region. Path segments are percent-encoded, slashes are
   * kept.
   */
  url(filePath: string): string {
    const key = encodeObjectKey(this.prefixedKey(filePath));

    if (this.urlPrefix !== null) {
      return `${this.urlPrefix}/${key}`;
    }

    return `${this.bucketBaseUrl()}/${key}`;
  }

  /**
   * The full object key for a disk-relative path (root prefix included) -
   * the cloud counterpart of the local adapter's absolute path
   */
  path(filePath: string): string {
    return this.prefixedKey(filePath);
  }

  /**
   * A presigned GetObject URL valid until `expiration` (seconds from now,
   * or a Date). When the disk configures a temporaryUrl base, its origin
   * replaces the signed one, mirroring Laravel's CDN-style overrides.
   */
  async temporaryUrl(filePath: string, expiration: Date | number, options: WriteOptions = {}): Promise<string> {
    const key = this.prefixedKey(filePath);
    const { visibility, ...rest } = options;
    const expiresIn = this.secondsUntil(expiration);

    const { client, packages } = await this.connection();

    let url: string;

    try {
      const command = new packages.GetObjectCommand({
        ...this.commandOptions(),
        ...rest,
        Bucket: this.bucket,
        Key: key,
      });
      url = await packages.getSignedUrl(client, command, { expiresIn });
    } catch (error) {
      if (error instanceof MissingS3DependencyException) {
        throw error;
      }

      throw new S3OperationFailedException('GetSignedUrl', key, error);
    }

    if (this.temporaryUrlBase === null) {
      return url;
    }

    return this.replaceOrigin(url, key);
  }

  // --- Internals ---

  /**
   * Resolve (and cache) the optional AWS SDK pair; a failed load is reset
   * so a later attempt can succeed once the packages are installed
   */
  protected async resolvePackages(): Promise<AwsS3Packages> {
    if (this.packagesPromise === null) {
      this.packagesPromise = this.loader().catch((error) => {
        this.packagesPromise = null;

        if (error instanceof MissingS3DependencyException) {
          throw error;
        }

        throw new MissingS3DependencyException(undefined, { cause: error });
      });
    }

    return this.packagesPromise;
  }

  protected async connection(): Promise<{ client: S3ClientLike; packages: AwsS3Packages }> {
    const packages = await this.resolvePackages();

    if (this.clientInstance === null) {
      this.clientInstance = new packages.S3Client(this.clientConfig());
    }

    return { client: this.clientInstance, packages };
  }

  /**
   * The S3Client configuration for this disk: region, endpoint, path-style
   * addressing and credentials. Secret material is handed to the SDK here
   * and nowhere else.
   */
  protected clientConfig(): Record<string, any> {
    const config: Record<string, any> = {
      region: this.config.region ?? 'us-east-1',
    };

    if (this.config.endpoint) {
      config.endpoint = this.config.endpoint;
    }

    if (this.pathStyle) {
      config.forcePathStyle = true;
    }

    const credentials = this.resolveCredentials();

    if (credentials !== undefined) {
      config.credentials = credentials;
    }

    return config;
  }

  /**
   * Normalise the configured credentials to the SDK shape; Laravel's
   * key/secret/token config keys map onto accessKeyId/secretAccessKey/
   * sessionToken, an explicit credentials object (or provider function)
   * passes through untouched, and its absence lets the SDK use its
   * default credential chain.
   */
  protected resolveCredentials(): Record<string, any> | (() => any) | undefined {
    const { credentials, key, secret, token } = this.config;

    if (credentials !== undefined && credentials !== null) {
      if (typeof credentials === 'function') {
        return credentials;
      }

      const explicit = credentials as Record<string, any>;

      if (typeof explicit.accessKeyId === 'string' || typeof explicit.secretAccessKey === 'string') {
        return explicit;
      }

      if (typeof explicit.key === 'string' && typeof explicit.secret === 'string') {
        return {
          accessKeyId: explicit.key,
          secretAccessKey: explicit.secret,
          ...(explicit.token ? { sessionToken: explicit.token } : {}),
        };
      }

      return explicit;
    }

    if (key && secret) {
      return {
        accessKeyId: key,
        secretAccessKey: secret,
        ...(token ? { sessionToken: token } : {}),
      };
    }

    return undefined;
  }

  /**
   * Run an SDK request, mapping the provider's error shapes onto the
   * framework exceptions: missing objects become FileNotFoundException
   * (or null when the caller opts out) and everything else becomes an
   * S3OperationFailedException with a credential-redacted message.
   */
  protected async attempt(
    operation: string,
    target: string,
    run: (client: S3ClientLike, packages: AwsS3Packages) => Promise<any>,
    missing: 'null' | 'throw' = 'throw'
  ): Promise<any> {
    const { client, packages } = await this.connection();

    try {
      return await run(client, packages);
    } catch (error) {
      if (
        error instanceof FileNotFoundException ||
        error instanceof PathTraversalException ||
        error instanceof MissingS3DependencyException ||
        error instanceof S3OperationFailedException
      ) {
        throw error;
      }

      if (isMissingObject(error)) {
        if (missing === 'null') {
          return null;
        }

        throw new FileNotFoundException(target, { cause: error });
      }

      throw new S3OperationFailedException(operation, target, error);
    }
  }

  /**
   * HeadObject with the shared missing/failure mapping
   */
  protected async head(key: string, missing: 'null' | 'throw' = 'throw'): Promise<any> {
    return this.attempt(
      'HeadObject',
      key,
      (client, packages) =>
        client.send(new packages.HeadObjectCommand({ ...this.commandOptions(), Bucket: this.bucket, Key: key })),
      missing
    );
  }

  /**
   * Page through ListObjectsV2 for a prefix, splitting the response into
   * object keys, zero-byte directory markers and common prefixes
   */
  protected async listing(
    prefix: string,
    delimiter: string | null
  ): Promise<{ files: string[]; markers: string[]; prefixes: string[] }> {
    const files: string[] = [];
    const markers: string[] = [];
    const prefixes: string[] = [];
    let token: string | undefined;

    do {
      const response = await this.attempt('ListObjectsV2', prefix, (client, packages) =>
        client.send(
          new packages.ListObjectsV2Command({
            ...this.commandOptions(),
            Bucket: this.bucket,
            Prefix: prefix,
            ...(delimiter !== null ? { Delimiter: delimiter } : {}),
            ...(token !== undefined ? { ContinuationToken: token } : {}),
          })
        )
      );

      for (const object of response?.Contents ?? []) {
        const key = String(object?.Key ?? '');

        if (key === '') {
          continue;
        }

        if (key.endsWith('/')) {
          if (!markers.includes(key)) {
            markers.push(key);
          }
        } else if (!files.includes(key)) {
          files.push(key);
        }
      }

      for (const group of response?.CommonPrefixes ?? []) {
        const groupPrefix = String(group?.Prefix ?? '');

        if (groupPrefix !== '' && !prefixes.includes(groupPrefix)) {
          prefixes.push(groupPrefix);
        }
      }

      token = response?.IsTruncated ? response?.NextContinuationToken : undefined;
    } while (token !== undefined);

    return { files, markers, prefixes };
  }

  /**
   * Disk-relative key (traversal-rejected) under the root prefix
   */
  protected prefixedKey(key: string): string {
    const normalized = assertSafeKey(key);

    if (normalized === '') {
      return this.root;
    }

    return this.root === '' ? normalized : `${this.root}/${normalized}`;
  }

  /**
   * The listing/prefixing form of a directory: always ends with a slash
   * when it names anything, and never escapes the root
   */
  protected prefixForDirectory(directory: string): string {
    const base = this.root === '' ? '' : `${this.root}/`;
    const normalized = assertSafeKey(directory).replace(/\/+$/, '');

    return normalized === '' ? base : `${base}${normalized}/`;
  }

  /**
   * Extra command input every request carries, the Flysystem $options
   * equivalent (e.g. ServerSideEncryption)
   */
  protected commandOptions(): Record<string, any> {
    return this.config.options ? { ...this.config.options } : {};
  }

  /**
   * Grant public-read ACL for public writes. Cloudflare R2 rejects ACLs,
   * so endpoints on r2.cloudflarestorage.com skip them, mirroring
   * Laravel's retain_visibility: false special case.
   */
  protected aclFor(visibility: S3Visibility): string | undefined {
    if (visibility !== 'public' || (this.config.endpoint ?? '').includes('r2.cloudflarestorage.com')) {
      return undefined;
    }

    return 'public-read';
  }

  protected resolveVisibility(value: unknown): S3Visibility {
    if (value === undefined || value === null) {
      return this.defaultVisibility;
    }

    if (value === 'public' || value === 'private') {
      return value;
    }

    throw new Error(
      `Unknown visibility [${typeof value === 'string' ? value : JSON.stringify(value)}]. The s3 driver supports "public" and "private".`
    );
  }

  /**
   * Virtual-hosted or path-style base URL for the bucket when the disk
   * configures no explicit url
   */
  protected bucketBaseUrl(): string {
    const region = this.config.region ?? 'us-east-1';

    if (!this.config.endpoint) {
      return `https://${this.bucket}.s3.${region}.amazonaws.com`;
    }

    const endpoint = this.config.endpoint.replace(/\/+$/, '');

    if (this.pathStyle) {
      return `${endpoint}/${this.bucket}`;
    }

    try {
      const url = new URL(endpoint);
      const port = url.port === '' ? '' : `:${url.port}`;

      return `${url.protocol}//${this.bucket}.${url.hostname}${port}`;
    } catch {
      return `${endpoint}/${this.bucket}`;
    }
  }

  /**
   * Swap the signed URL's origin for the configured temporaryUrl base,
   * keeping the path and the signature query intact
   */
  protected replaceOrigin(url: string, key: string): string {
    let signed: URL;
    let base: URL;

    try {
      signed = new URL(url);
      base = new URL(`${this.temporaryUrlBase}/`);
    } catch (error) {
      throw new S3OperationFailedException(
        'GetSignedUrl',
        key,
        new Error(`the temporaryUrl configuration [${this.temporaryUrlBase}] is not a valid URL`)
      );
    }

    signed.protocol = base.protocol;
    signed.hostname = base.hostname;
    signed.port = base.port;

    return signed.toString();
  }

  /**
   * Positive seconds-to-live for the presigner, from a number of seconds
   * or an absolute Date
   */
  protected secondsUntil(expiration: Date | number): number {
    const seconds =
      expiration instanceof Date
        ? Math.ceil((expiration.getTime() - Date.now()) / 1000)
        : Math.ceil(Number(expiration));

    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new RangeError('The s3 temporary URL expiration must be a positive number of seconds or a future Date.');
    }

    return seconds;
  }
}

/**
 * Whether an SDK error names a missing object (HeadObject 404s as
 * NotFound, GetObject as NoSuchKey) rather than a bucket-level problem
 */
function isMissingObject(error: unknown): boolean {
  const candidate = error as {
    name?: string;
    Code?: string;
    __type?: string;
    $metadata?: { httpStatusCode?: number };
    statusCode?: number;
  } | null;

  const code = String(candidate?.Code ?? candidate?.name ?? candidate?.__type ?? '');

  if (code === 'NoSuchBucket' || code === 'InvalidBucketName' || code === 'AllAccessDisabled') {
    return false;
  }

  const status = Number(candidate?.$metadata?.httpStatusCode ?? candidate?.statusCode ?? 0);

  return code === 'NotFound' || code === 'NoSuchKey' || status === 404;
}
