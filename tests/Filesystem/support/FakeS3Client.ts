/**
 * FakeS3Client - an in-memory stand-in for the AWS SDK v3 pair
 *
 * Mirrors the shapes S3FilesystemAdapter consumes: command classes that
 * capture their input, an S3Client whose send() runs them against a Map,
 * and a getSignedUrl that produces presigned-style URLs. It emulates the
 * pieces of real S3 semantics the adapter relies on - 404/NotFound and
 * NoSuchKey errors, DeleteObjects response-body Errors, prefix + delimiter
 * grouping with CommonPrefixes, continuation-token pagination, idempotent
 * deletes - so the whole adapter runs against the fake without the optional
 * SDK installed.
 */

import { createHash } from 'crypto';
import type { AwsS3Packages, S3ClientLike, S3CommandLike } from '@/Filesystem/S3FilesystemAdapter';
import { contentsToBuffer } from '@/Filesystem/Support/contents';

/** One stored object, as the fake keeps it */
export interface FakeS3Object {
  body: Buffer;
  contentType: string | null;
  etag: string;
  lastModified: Date;
  metadata: Record<string, string>;
  acl: string | null;
}

/** A recorded command the adapter sent */
export interface FakeS3Call {
  command: string;
  input: Record<string, any>;
}

export interface FakeS3ClientConfig {
  /** Pre-seed the store; values may be raw contents or full objects */
  seed?: Record<string, string | Buffer | Partial<FakeS3Object>>;
  /** Page listings this small to force continuation-token handling */
  maxKeys?: number;
  /** Return an error to fail a command before it runs */
  fail?: (command: string, input: Record<string, any>) => Error | null | undefined;
}

export interface FakeS3Packages extends AwsS3Packages {
  /** The object store, keyed by full object key */
  store: Map<string, FakeS3Object>;
  /** Every command the adapter sent, in order */
  calls: FakeS3Call[];
  /** Config handed to each constructed S3Client */
  clientConfigs: Record<string, any>[];
  /** Sorted object keys */
  keys(): string[];
  /** Put an object directly, bypassing the adapter */
  putObject(key: string, body: string | Buffer, overrides?: Partial<FakeS3Object>): FakeS3Object;
}

/** Build an error shaped like the ones AWS SDK v3 throws */
export function fakeS3Error(name: string, message: string, httpStatusCode = 404): Error {
  return Object.assign(new Error(message), { name, Code: name, $metadata: { httpStatusCode } });
}

function md5(body: Buffer): string {
  return createHash('md5').update(body).digest('hex');
}

function normalizeSeed(value: string | Buffer | Partial<FakeS3Object>): FakeS3Object {
  if (typeof value === 'string' || Buffer.isBuffer(value)) {
    const body = Buffer.from(value);

    return {
      body,
      contentType: null,
      etag: md5(body),
      lastModified: new Date(),
      metadata: {},
      acl: null,
    };
  }

  const body = Buffer.from(value.body ?? '');

  return {
    body,
    contentType: value.contentType ?? null,
    etag: value.etag ?? md5(body),
    lastModified: value.lastModified ?? new Date(),
    metadata: value.metadata ?? {},
    acl: value.acl ?? null,
  };
}

/**
 * A GetObject body with the SDK stream-mixin shape plus an async
 * iterator, so both eager reads and stream reads work
 */
class FakeS3Body {
  private readonly buffer: Buffer;

  constructor(buffer: Buffer) {
    this.buffer = buffer;
  }

  async transformToString(): Promise<string> {
    return this.buffer.toString('utf-8');
  }

  async transformToUint8Array(): Promise<Uint8Array> {
    return new Uint8Array(this.buffer);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Buffer> {
    yield this.buffer;
  }
}

/**
 * Build the fake SDK bundle: command constructors, a client running them
 * against memory, and a presigner producing X-Amz-style URLs
 */
export function createFakeS3Packages(config: FakeS3ClientConfig = {}): FakeS3Packages {
  const store = new Map<string, FakeS3Object>();
  const calls: FakeS3Call[] = [];
  const clientConfigs: Record<string, any>[] = [];

  for (const [key, value] of Object.entries(config.seed ?? {})) {
    store.set(key, normalizeSeed(value));
  }

  const command = (name: string) =>
    class implements S3CommandLike {
      public readonly commandName = name;
      public readonly input: Record<string, any>;

      constructor(input: Record<string, any>) {
        this.input = input;
      }
    };

  const requireObject = (key: string): FakeS3Object => {
    const object = store.get(key);

    if (object === undefined) {
      throw fakeS3Error('NoSuchKey', `The specified key does not exist: ${key}.`, 404);
    }

    return object;
  };

  const listObjectsV2 = (input: Record<string, any>) => {
    const prefix = String(input.Prefix ?? '');
    const delimiter = input.Delimiter ? String(input.Delimiter) : null;

    const matched = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();

    const contents: string[] = [];
    const commonPrefixes: string[] = [];

    for (const key of matched) {
      const rest = key.slice(prefix.length);

      if (delimiter === null || rest === '' || !rest.includes(delimiter)) {
        contents.push(key);
        continue;
      }

      const group = prefix + rest.slice(0, rest.indexOf(delimiter) + delimiter.length);

      if (!commonPrefixes.includes(group)) {
        commonPrefixes.push(group);
      }
    }

    const maxKeys = Number(input.MaxKeys ?? config.maxKeys ?? 1000);
    const start = input.ContinuationToken ? Number(input.ContinuationToken) : 0;
    const page = contents.slice(start, start + maxKeys);
    const truncated = start + maxKeys < contents.length;

    return {
      Name: String(input.Bucket ?? ''),
      Prefix: prefix,
      KeyCount: page.length,
      Contents: page.map((key) => {
        const entry = requireObject(key);

        return {
          Key: key,
          Size: entry.body.byteLength,
          LastModified: entry.lastModified,
          ETag: `"${entry.etag}"`,
        };
      }),
      ...(commonPrefixes.length > 0 ? { CommonPrefixes: commonPrefixes.map((Prefix) => ({ Prefix })) } : {}),
      IsTruncated: truncated,
      ...(truncated ? { NextContinuationToken: String(start + maxKeys) } : {}),
    };
  };

  const send = async (client: FakeS3Client, commandLike: S3CommandLike): Promise<any> => {
    const name = (commandLike as { commandName?: string }).commandName ?? 'Unknown';
    const input = commandLike.input;

    calls.push({ command: name, input });

    const forced = config.fail?.(name, input);

    if (forced) {
      throw forced;
    }

    switch (name) {
      case 'PutObject': {
        const body = await contentsToBuffer(input.Body ?? '');
        const object: FakeS3Object = {
          body,
          contentType: input.ContentType ?? null,
          etag: md5(body),
          lastModified: new Date(),
          metadata: input.Metadata ?? {},
          acl: input.ACL ?? null,
        };

        store.set(String(input.Key), object);

        return { ETag: `"${object.etag}"` };
      }

      case 'GetObject': {
        const object = requireObject(String(input.Key));

        return {
          Body: new FakeS3Body(object.body),
          ContentType: object.contentType ?? undefined,
          ContentLength: object.body.byteLength,
          ETag: `"${object.etag}"`,
          LastModified: object.lastModified,
          Metadata: object.metadata,
        };
      }

      case 'HeadObject': {
        const key = String(input.Key);
        const object = store.get(key);

        if (object === undefined) {
          throw fakeS3Error('NotFound', `Not Found: ${key}`, 404);
        }

        return {
          ContentType: object.contentType ?? undefined,
          ContentLength: object.body.byteLength,
          ETag: `"${object.etag}"`,
          LastModified: object.lastModified,
          Metadata: object.metadata,
          ...(object.acl ? { ACL: object.acl } : {}),
        };
      }

      case 'DeleteObject':
        // S3 deletes are idempotent: deleting a missing key succeeds
        store.delete(String(input.Key));

        return {};

      case 'DeleteObjects': {
        const objects: Array<{ Key: string }> = input.Delete?.Objects ?? [];

        for (const entry of objects) {
          store.delete(String(entry.Key));
        }

        return { Deleted: objects.map((entry) => ({ Key: entry.Key })), Errors: [] };
      }

      case 'CopyObject': {
        const source = String(input.CopySource);
        const withoutBucket = source.slice(source.indexOf('/') + 1);
        const sourceKey = withoutBucket
          .split('/')
          .map((segment) => decodeURIComponent(segment))
          .join('/');

        const original = requireObject(sourceKey);
        const copy: FakeS3Object =
          input.MetadataDirective === 'REPLACE'
            ? { ...original, metadata: input.Metadata ?? {}, contentType: input.ContentType ?? original.contentType }
            : { ...original, lastModified: new Date() };

        store.set(String(input.Key), copy);

        return { CopyObjectResult: { ETag: `"${copy.etag}"` } };
      }

      case 'ListObjectsV2':
        return listObjectsV2(input);

      default:
        throw new Error(`FakeS3Client received an unsupported command [${name}].`);
    }
  };

  class FakeS3Client implements S3ClientLike {
    public readonly s3Config: Record<string, any>;

    constructor(s3Config: Record<string, any>) {
      this.s3Config = s3Config;
      clientConfigs.push(s3Config);
    }

    send(commandLike: S3CommandLike): Promise<any> {
      return send(this, commandLike);
    }
  }

  const packages: FakeS3Packages = {
    S3Client: FakeS3Client as unknown as AwsS3Packages['S3Client'],
    CopyObjectCommand: command('CopyObject') as unknown as AwsS3Packages['CopyObjectCommand'],
    DeleteObjectCommand: command('DeleteObject') as unknown as AwsS3Packages['DeleteObjectCommand'],
    DeleteObjectsCommand: command('DeleteObjects') as unknown as AwsS3Packages['DeleteObjectsCommand'],
    GetObjectCommand: command('GetObject') as unknown as AwsS3Packages['GetObjectCommand'],
    HeadObjectCommand: command('HeadObject') as unknown as AwsS3Packages['HeadObjectCommand'],
    ListObjectsV2Command: command('ListObjectsV2') as unknown as AwsS3Packages['ListObjectsV2Command'],
    PutObjectCommand: command('PutObject') as unknown as AwsS3Packages['PutObjectCommand'],
    getSignedUrl: async (client, commandLike, options) => {
      calls.push({ command: 'GetSignedUrl', input: { ...commandLike.input, expiresIn: options?.expiresIn } });

      const forced = config.fail?.('GetSignedUrl', commandLike.input);

      if (forced) {
        throw forced;
      }

      const input = commandLike.input as { Bucket: string; Key: string };
      const s3Config = (client as FakeS3Client).s3Config ?? {};
      const accessKeyId = String(s3Config.credentials?.accessKeyId ?? 'AKIAIOSFODNN7EXAMPLE');
      const host = s3Config.forcePathStyle
        ? `${String(s3Config.endpoint ?? 'https://s3.example.com').replace(/\/+$/, '')}/${input.Bucket}`
        : `${input.Bucket}.s3.${s3Config.region ?? 'us-east-1'}.amazonaws.com`;

      const path = input.Key.split('/').map(encodeURIComponent).join('/');

      return (
        `https://${host}/${path}` +
        `?X-Amz-Algorithm=AWS4-HMAC-SHA256` +
        `&X-Amz-Credential=${encodeURIComponent(`${accessKeyId}/20260101/us-east-1/s3/aws4_request`)}` +
        `&X-Amz-Expires=${options?.expiresIn ?? 0}` +
        `&X-Amz-Signature=${createHash('sha256')
          .update(`${host}/${path}/${options?.expiresIn ?? 0}`)
          .digest('hex')
          .slice(0, 16)}`
      );
    },
    store,
    calls,
    clientConfigs,
    keys: () => [...store.keys()].sort(),
    putObject: (key, body, overrides) => {
      const object: FakeS3Object = {
        ...normalizeSeed(body),
        ...overrides,
        body: Buffer.from(body),
      };

      object.etag = object.etag ?? md5(object.body);
      store.set(key, object);

      return object;
    },
  };

  return packages;
}

/**
 * A ready-made loader seam for S3FilesystemAdapter: pass this wherever the
 * adapter would otherwise lazily import the real SDK
 */
export function fakeS3Packages(config: FakeS3ClientConfig = {}): {
  packages: FakeS3Packages;
  load: () => Promise<AwsS3Packages>;
} {
  const packages = createFakeS3Packages(config);

  return { packages, load: async () => packages };
}
