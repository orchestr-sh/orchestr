import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { S3AdapterConfig } from '@/Filesystem/S3FilesystemAdapter';
import { FileNotFoundException } from '@/Filesystem/FileNotFoundException';
import { FilesystemManager } from '@/Filesystem/FilesystemManager';
import { MissingS3DependencyException } from '@/Filesystem/MissingS3DependencyException';
import { PathTraversalException } from '@/Filesystem/PathTraversalException';
import { S3FilesystemAdapter } from '@/Filesystem/S3FilesystemAdapter';
import { S3OperationFailedException } from '@/Filesystem/S3OperationFailedException';
import type { FakeS3ClientConfig, FakeS3Packages } from './support/FakeS3Client';
import { fakeS3Packages } from './support/FakeS3Client';

interface Harness {
  adapter: S3FilesystemAdapter;
  fake: FakeS3Packages;
}

function makeAdapter(config: Partial<S3AdapterConfig> = {}, fakeConfig: FakeS3ClientConfig = {}): Harness {
  const fake = fakeS3Packages(fakeConfig);
  const adapter = new S3FilesystemAdapter({ bucket: 'media', region: 'eu-west-1', ...config }, fake.load);

  return { adapter, fake: fake.packages };
}

function commandsOf(fake: FakeS3Packages, name: string): Array<Record<string, any>> {
  return fake.calls.filter((call) => call.command === name).map((call) => call.input);
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];

  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks);
}

describe('S3FilesystemAdapter (faked AWS SDK)', () => {
  let directory: string;

  afterEach(() => {
    if (directory) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function tempDir(): string {
    directory = mkdtempSync(join(tmpdir(), 'orchestr-s3-'));
    return directory;
  }

  describe('writes and reads', () => {
    it('round-trips strings, Buffers and streams through the client', async () => {
      const { adapter, fake } = makeAdapter();

      expect(await adapter.put('a/b.txt', 'x')).toBe(true);
      expect(fake.keys()).toEqual(['a/b.txt']);
      expect((await adapter.get('a/b.txt'))?.toString()).toBe('x');

      await adapter.put('bytes.bin', Buffer.from([0x00, 0x01, 0x02]));
      expect(await adapter.get('bytes.bin')).toEqual(Buffer.from([0x00, 0x01, 0x02]));

      await adapter.put('streamed.txt', Readable.from(Buffer.from('streamed contents')));
      expect((await adapter.get('streamed.txt'))?.toString()).toBe('streamed contents');

      expect(await adapter.get('nothing/here.txt')).toBeNull();
    });

    it('round-trips through a faked client via the manager and disk', async () => {
      const fake = fakeS3Packages();
      const manager = new FilesystemManager(
        {
          default: 's3',
          disks: { s3: { driver: 's3', bucket: 'media', region: 'eu-west-1', root: 'app', packages: fake.load } },
        },
        tempDir()
      );

      const disk = manager.disk('s3');

      expect(await disk.put('a/b.txt', 'x')).toBe(true);
      expect(fake.packages.keys()).toEqual(['app/a/b.txt']);
      expect((await disk.get('a/b.txt'))?.toString()).toBe('x');
      expect(await disk.missing('a/gone.txt')).toBe(true);

      // the widened put contract accepts streams end-to-end
      expect(await disk.put('a/stream.txt', Readable.from(Buffer.from('via disk')))).toBe(true);
      expect((await disk.get('a/stream.txt'))?.toString()).toBe('via disk');
    });

    it('writes from writeStream and reads back via readStream', async () => {
      const { adapter } = makeAdapter();

      expect(await adapter.writeStream('docs/report.pdf', Readable.from(Buffer.from('%PDF-1.7 bytes')))).toBe(true);

      const { stream, mimeType } = await adapter.readStream('docs/report.pdf');
      expect((await collect(stream)).toString()).toBe('%PDF-1.7 bytes');
      expect(mimeType).toBe('application/pdf');

      await expect(adapter.readStream('docs/ghost.pdf')).rejects.toBeInstanceOf(FileNotFoundException);
    });

    it('appends and prepends by reading and rewriting the object', async () => {
      const { adapter } = makeAdapter();

      await adapter.put('log.txt', 'b');
      await adapter.append('log.txt', 'c');
      await adapter.prepend('log.txt', 'a');

      expect((await adapter.get('log.txt'))?.toString()).toBe('abc');

      // creating missing files works like the local driver's append
      await adapter.append('fresh.txt', 'first');
      expect((await adapter.get('fresh.txt'))?.toString()).toBe('first');
    });
  });

  describe('existence, deletes, copies and moves', () => {
    it('reports existence for objects and directory markers', async () => {
      const { adapter } = makeAdapter();

      await adapter.put('present.txt', 'x');
      await adapter.makeDirectory('empty');

      expect(await adapter.exists('present.txt')).toBe(true);
      expect(await adapter.exists('empty')).toBe(true);
      expect(await adapter.missing('empty')).toBe(false);
      expect(await adapter.exists('absent.txt')).toBe(false);
      expect(await adapter.missing('absent.txt')).toBe(true);
    });

    it('deletes objects idempotently like S3 does', async () => {
      const { adapter } = makeAdapter();

      await adapter.put('gone-soon.txt', 'x');
      expect(await adapter.delete('gone-soon.txt')).toBe(true);
      expect(await adapter.exists('gone-soon.txt')).toBe(false);
      expect(await adapter.delete('gone-soon.txt')).toBe(true);
    });

    it('copies server-side and moves by copy plus delete', async () => {
      const { adapter, fake } = makeAdapter();

      await adapter.put('src.txt', 'content');

      expect(await adapter.copy('src.txt', 'nested/copy.txt')).toBe(true);
      expect((await adapter.get('nested/copy.txt'))?.toString()).toBe('content');
      expect(commandsOf(fake, 'CopyObject')[0]).toMatchObject({
        Bucket: 'media',
        Key: 'nested/copy.txt',
        CopySource: 'media/src.txt',
      });

      expect(await adapter.copy('ghost.txt', 'never.txt')).toBe(false);

      expect(await adapter.move('src.txt', 'nested/moved.txt')).toBe(true);
      expect(await adapter.exists('src.txt')).toBe(false);
      expect((await adapter.get('nested/moved.txt'))?.toString()).toBe('content');

      expect(await adapter.move('ghost.txt', 'never.txt')).toBe(false);
    });
  });

  describe('metadata', () => {
    it('reports size and last modification time', async () => {
      const { adapter } = makeAdapter();

      const before = Math.floor(Date.now() / 1000);
      await adapter.put('metered.txt', '12345');

      expect(await adapter.size('metered.txt')).toBe(5);
      expect(await adapter.lastModified('metered.txt')).toBeGreaterThanOrEqual(before);
    });

    it('detects MIME types from writes and reads them back', async () => {
      const { adapter, fake } = makeAdapter();

      await adapter.put('logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      expect(commandsOf(fake, 'PutObject')[0].ContentType).toBe('image/png');
      expect(await adapter.mimeType('logo.png')).toBe('image/png');

      // explicit options win over extension detection
      await adapter.put('data.json', '{}', { ContentType: 'application/geo+json' });
      expect(await adapter.mimeType('data.json')).toBe('application/geo+json');

      // unknown extensions fall back to octet-stream at write time
      await adapter.put('mystery.qqq', 'x');
      expect(commandsOf(fake, 'PutObject').at(-1)?.ContentType).toBe('application/octet-stream');
    });

    it('returns the ETag-based checksum for stored objects', async () => {
      const { adapter } = makeAdapter();

      await adapter.put('hash.txt', '12345');

      expect(await adapter.checksum('hash.txt')).toBe(createHash('md5').update('12345').digest('hex'));
      await expect(adapter.checksum('hash-missing.txt')).rejects.toBeInstanceOf(FileNotFoundException);
    });

    it('maps missing objects to FileNotFoundException on metadata reads', async () => {
      const { adapter } = makeAdapter();

      await expect(adapter.size('nope.txt')).rejects.toBeInstanceOf(FileNotFoundException);
      await expect(adapter.lastModified('nope.txt')).rejects.toBeInstanceOf(FileNotFoundException);
      await expect(adapter.mimeType('nope.txt')).rejects.toBeInstanceOf(FileNotFoundException);

      // and reports the disk-relative key that was resolved
      await expect(adapter.size('nope.txt')).rejects.toThrow(/File not found at path: nope\.txt/);
    });
  });

  describe('listings', () => {
    it('lists files and directories shallow and recursively, honouring the root prefix', async () => {
      const { adapter } = makeAdapter({ root: 'app' });

      await adapter.put('root.txt', '1');
      await adapter.put('docs/a.md', '2');
      await adapter.put('docs/deep/b.md', '3');
      await adapter.makeDirectory('empty');

      expect(await adapter.listFiles('', false)).toEqual(['root.txt']);
      expect(await adapter.listFiles('docs', false)).toEqual(['a.md']);
      expect(await adapter.listFiles('', true)).toEqual(['docs/a.md', 'docs/deep/b.md', 'root.txt']);
      expect(await adapter.listFiles('nowhere', true)).toEqual([]);

      expect(await adapter.listDirectories('', false)).toEqual(['docs', 'empty']);
      expect(await adapter.listDirectories('', true)).toEqual(['docs', 'docs/deep']);
      expect(await adapter.listDirectories('docs', false)).toEqual(['deep']);
    });

    it('returns disk-relative keys without root or directory markers', async () => {
      const { adapter, fake } = makeAdapter({ root: 'storage/app' });

      await adapter.put('notes/x.txt', 'x');
      expect(fake.keys()).toEqual(['storage/app/notes/x.txt']);
      expect(await adapter.listFiles('', true)).toEqual(['notes/x.txt']);
      expect(adapter.path('notes/x.txt')).toBe('storage/app/notes/x.txt');
    });

    it('follows continuation tokens until every page is read', async () => {
      const { adapter, fake } = makeAdapter({}, { maxKeys: 1 });

      await adapter.put('one.txt', '1');
      await adapter.put('two.txt', '2');
      await adapter.put('three.txt', '3');

      expect(await adapter.listFiles('', true)).toEqual(['one.txt', 'three.txt', 'two.txt']);
      expect(commandsOf(fake, 'ListObjectsV2').length).toBeGreaterThanOrEqual(3);
    });

    it('makes and deletes directories including nested content', async () => {
      const { adapter, fake } = makeAdapter();

      expect(await adapter.makeDirectory('build/cache')).toBe(true);
      expect(fake.keys()).toEqual(['build/cache/']);
      expect(commandsOf(fake, 'PutObject')[0].Body).toBe('');

      await adapter.put('build/cache/thing.js', 'x');
      await adapter.put('build/other.js', 'y');

      expect(await adapter.deleteDirectory('build')).toBe(true);
      expect(fake.keys()).toEqual([]);

      // deleting a missing directory is a no-op success
      expect(await adapter.deleteDirectory('never/there')).toBe(true);
    });

    it('deletes every key under the prefix across listing pages', async () => {
      const { adapter, fake } = makeAdapter({}, { maxKeys: 2 });

      for (let index = 0; index < 5; index += 1) {
        await adapter.put(`bulk/${index}.txt`, 'x');
      }

      expect(await adapter.deleteDirectory('bulk')).toBe(true);
      expect(fake.keys()).toEqual([]);
    });
  });

  describe('paths and traversal', () => {
    it('rejects .. escapes on every entry point like the local disk', async () => {
      const { adapter, fake } = makeAdapter();

      await expect(adapter.put('../escape.txt', 'x')).rejects.toBeInstanceOf(PathTraversalException);
      await expect(adapter.get('../../etc/passwd')).rejects.toBeInstanceOf(PathTraversalException);
      await expect(adapter.copy('a/../../b', 'c.txt')).rejects.toBeInstanceOf(PathTraversalException);
      await expect(adapter.listFiles('../outside', true)).rejects.toBeInstanceOf(PathTraversalException);
      await expect(adapter.deleteDirectory('..')).rejects.toBeInstanceOf(PathTraversalException);
      expect(() => adapter.path('a/../../b')).toThrow(PathTraversalException);
      expect(() => adapter.url('../b')).toThrow(PathTraversalException);

      expect(fake.keys()).toEqual([]);
    });

    it('rejects even .. segments that would normalize back inside the root', async () => {
      const { adapter } = makeAdapter();

      await expect(adapter.put('notes/../notes/x.txt', 'x')).rejects.toBeInstanceOf(PathTraversalException);
    });

    it('anchors leading slashes under the root prefix', async () => {
      const { adapter, fake } = makeAdapter({ root: 'app' });

      expect(await adapter.put('/tmp/sneaky.txt', 'safe')).toBe(true);
      expect(fake.keys()).toEqual(['app/tmp/sneaky.txt']);
      expect(adapter.path('/tmp/sneaky.txt')).toBe('app/tmp/sneaky.txt');
    });
  });

  describe('urls', () => {
    it('uses the configured url base with percent-encoded keys', async () => {
      const { adapter } = makeAdapter({ url: 'https://cdn.example/files/', root: 'app' });

      expect(adapter.url('docs/my file%20x.png')).toBe('https://cdn.example/files/app/docs/my%20file%2520x.png');
      expect(adapter.url('/avatars/photo.png')).toBe('https://cdn.example/files/app/avatars/photo.png');
      expect(adapter.url('root.txt')).toBe('https://cdn.example/files/app/root.txt');
    });

    it('derives virtual-hosted AWS urls without a url or endpoint', () => {
      const { adapter } = makeAdapter();

      expect(adapter.url('a file.txt')).toBe('https://media.s3.eu-west-1.amazonaws.com/a%20file.txt');
    });

    it('honours endpoints with path-style and virtual-host addressing', () => {
      const pathStyle = makeAdapter({ endpoint: 'https://minio.local:9000/', usePathStyleEndpoint: true });
      expect(pathStyle.adapter.url('docs/x.txt')).toBe('https://minio.local:9000/media/docs/x.txt');

      const virtualHost = makeAdapter({ endpoint: 'https://minio.local:9000' });
      expect(virtualHost.adapter.url('docs/x.txt')).toBe('https://media.minio.local:9000/docs/x.txt');

      // snake_case Laravel config keys work too
      const snake = makeAdapter({ endpoint: 'https://minio.local', use_path_style_endpoint: true });
      expect(snake.adapter.url('x.txt')).toBe('https://minio.local/media/x.txt');
    });
  });

  describe('temporary urls', () => {
    it('signs get requests with the requested expiry in seconds', async () => {
      const { adapter } = makeAdapter({ root: 'app' });

      const url = await adapter.temporaryUrl('private/report.pdf', 900);

      expect(url).toContain('/app/private/report.pdf?');
      expect(url).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
      expect(url).toContain('X-Amz-Expires=900');
      expect(url).toMatch(/X-Amz-Signature=[0-9a-f]+/);

      const parsed = new URL(url);
      const expires = Number(parsed.searchParams.get('X-Amz-Expires'));
      expect(expires).toBe(900);
    });

    it('accepts Date expirations and rejects non-future ones', async () => {
      const { adapter } = makeAdapter();

      const soon = await adapter.temporaryUrl('x.txt', new Date(Date.now() + 30_000));
      expect(Number(new URL(soon).searchParams.get('X-Amz-Expires'))).toBeGreaterThan(0);
      expect(Number(new URL(soon).searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(30);

      await expect(adapter.temporaryUrl('x.txt', 0)).rejects.toBeInstanceOf(RangeError);
      await expect(adapter.temporaryUrl('x.txt', new Date(Date.now() - 60_000))).rejects.toBeInstanceOf(RangeError);
    });

    it('replaces the signed origin with a configured temporaryUrl base', async () => {
      const { adapter } = makeAdapter({ temporaryUrl: 'https://cdn.example/' });

      const url = await adapter.temporaryUrl('videos/clip.mp4', 60);

      expect(url.startsWith('https://cdn.example/videos/clip.mp4?X-Amz-')).toBe(true);
    });

    it('is reachable through the disk and passes options to the signer', async () => {
      const fake = fakeS3Packages();
      const manager = new FilesystemManager(
        { disks: { s3: { driver: 's3', bucket: 'media', region: 'eu-west-1', packages: fake.load } } },
        tempDir()
      );

      const url = await manager.disk('s3').temporaryUrl('x.txt', 45, { ResponseContentType: 'text/plain' });

      expect(url).toContain('X-Amz-Expires=45');
      expect(commandsOf(fake.packages, 'GetSignedUrl')[0]).toMatchObject({ ResponseContentType: 'text/plain' });
    });
  });

  describe('visibility and request shaping', () => {
    it('grants public-read ACLs for public writes by default', async () => {
      const { adapter, fake } = makeAdapter();

      await adapter.put('open.txt', 'x');
      expect(commandsOf(fake, 'PutObject')[0].ACL).toBe('public-read');
    });

    it('skips ACLs for private visibility and honours per-write overrides', async () => {
      const { adapter, fake } = makeAdapter({ visibility: 'private' });

      await adapter.put('quiet.txt', 'x');
      expect(commandsOf(fake, 'PutObject')[0].ACL).toBeUndefined();

      await adapter.put('shared.txt', 'x', { visibility: 'public' });
      expect(commandsOf(fake, 'PutObject').at(-1)?.ACL).toBe('public-read');

      const { adapter: publicAdapter, fake: publicFake } = makeAdapter();
      await publicAdapter.put('quiet-in-public.txt', 'x', { visibility: 'private' });
      expect(commandsOf(publicFake, 'PutObject')[0].ACL).toBeUndefined();
    });

    it('never sends ACLs to Cloudflare R2 endpoints', async () => {
      const { adapter, fake } = makeAdapter({ endpoint: 'https://acct.r2.cloudflarestorage.com' });

      await adapter.put('r2.txt', 'x');

      expect(commandsOf(fake, 'PutObject')[0].ACL).toBeUndefined();
    });

    it('rejects unknown visibility values with a clear message', async () => {
      const { adapter } = makeAdapter();

      await expect(adapter.put('x.txt', 'y', { visibility: 'sideways' })).rejects.toThrow(
        /Unknown visibility \[sideways\]/
      );
    });

    it('merges disk-level options and per-write options into the command input', async () => {
      const { adapter, fake } = makeAdapter({ options: { ExpectedBucketOwner: '123456789012' } });

      await adapter.put('owned.txt', 'x', { ServerSideEncryption: 'aws:kms', CacheControl: 'max-age=60' });

      expect(commandsOf(fake, 'PutObject')[0]).toMatchObject({
        Bucket: 'media',
        Key: 'owned.txt',
        ExpectedBucketOwner: '123456789012',
        ServerSideEncryption: 'aws:kms',
        CacheControl: 'max-age=60',
      });
    });

    it('configures the SDK client with region, endpoint, path style and credentials', async () => {
      const { adapter, fake } = makeAdapter({
        key: 'AKIAEXAMPLE',
        secret: 'shhh-secret',
        token: 'session-token',
        region: 'auto',
        endpoint: 'https://minio.local:9000',
        usePathStyleEndpoint: true,
      });

      await adapter.put('x.txt', 'x');

      expect(fake.clientConfigs[0]).toEqual({
        region: 'auto',
        endpoint: 'https://minio.local:9000',
        forcePathStyle: true,
        credentials: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'shhh-secret', sessionToken: 'session-token' },
      });
    });

    it('maps a credentials object and passes providers through', async () => {
      const aliased = makeAdapter({ credentials: { key: 'AK', secret: 'SK' } });
      await aliased.adapter.put('x.txt', 'x');
      expect(aliased.fake.clientConfigs[0].credentials).toEqual({ accessKeyId: 'AK', secretAccessKey: 'SK' });

      const provider = async () => ({ accessKeyId: 'AK', secretAccessKey: 'SK' });
      const injected = makeAdapter({ credentials: provider as any });
      await injected.adapter.put('x.txt', 'x');
      expect(injected.fake.clientConfigs[0].credentials).toBe(provider);
    });

    it('omits credentials so the default chain applies when none are configured', async () => {
      const { adapter, fake } = makeAdapter();

      await adapter.put('x.txt', 'x');

      expect(fake.clientConfigs[0]).not.toHaveProperty('credentials');
    });
  });

  describe('failure mapping', () => {
    it('wraps provider failures in an actionable, credential-redacted exception', async () => {
      const secret = 'super-secret-value';
      const { adapter } = makeAdapter(
        { secret },
        {
          fail: (command) =>
            command === 'HeadObject'
              ? Object.assign(
                  new Error(`Access Denied: aws_secret_access_key=${secret} via https://x.test/o?sig=abc`),
                  {
                    name: 'AccessDenied',
                    Code: 'AccessDenied',
                    $metadata: { httpStatusCode: 403 },
                  }
                )
              : null,
        }
      );

      const error = await adapter.size('guarded.txt').catch((thrown) => thrown);

      expect(error).toBeInstanceOf(S3OperationFailedException);
      expect(error.message).toContain('HeadObject');
      expect(error.operation).toBe('HeadObject');
      expect(error.code).toBe('AccessDenied');
      expect(error.statusCode).toBe(403);
      expect(error.message).not.toContain(secret);
      expect(error.message).toContain('<redacted>');
      expect((error as Error & { cause: Error }).cause.message).toContain(secret); // cause kept for debugging only
    });

    it('treats NoSuchBucket as a provider failure, not a missing file', async () => {
      const { adapter } = makeAdapter(
        {},
        {
          fail: (command) => (command === 'HeadObject' ? fakeNotFound('NoSuchBucket', 404) : null),
        }
      );

      await expect(adapter.size('x.txt')).rejects.toBeInstanceOf(S3OperationFailedException);
    });

    it('fails loudly when the bucket is not configured', () => {
      expect(() => new S3FilesystemAdapter({} as S3AdapterConfig)).toThrow(/requires a "bucket" configuration/);

      const manager = new FilesystemManager({ disks: { broken: { driver: 's3' } } }, tempDir());
      expect(() => manager.disk('broken')).toThrow(/The s3 disk \[broken\] requires a "bucket"/);
    });
  });
});

describe('S3FilesystemAdapter without the optional AWS SDK', () => {
  it('reports one actionable install message when the packages are missing', async () => {
    const adapter = new S3FilesystemAdapter({ bucket: 'media', region: 'eu-west-1' });

    const error = await adapter.put('x.txt', 'y').catch((thrown) => thrown);

    expect(error).toBeInstanceOf(MissingS3DependencyException);
    expect(error.message).toContain("'@aws-sdk/client-s3' and '@aws-sdk/s3-request-presigner'");
    expect(error.message).toContain('npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner');
  });

  it('retries the lazy resolution after a failed attempt', async () => {
    const adapter = new S3FilesystemAdapter({ bucket: 'media' });

    await expect(adapter.get('x.txt')).rejects.toBeInstanceOf(MissingS3DependencyException);
    await expect(adapter.get('x.txt')).rejects.toBeInstanceOf(MissingS3DependencyException);
  });

  it('still builds disks and urls without touching the SDK', () => {
    const manager = new FilesystemManager({ disks: { s3: { driver: 's3', bucket: 'media' } } });

    const disk = manager.disk('s3');

    expect(disk.getAdapter()).toBeInstanceOf(S3FilesystemAdapter);
    expect(disk.url('photo.png')).toBe('https://media.s3.us-east-1.amazonaws.com/photo.png');
  });
});

function fakeNotFound(code: string, status: number): Error {
  return Object.assign(new Error(`${code}`), { name: code, Code: code, $metadata: { httpStatusCode: status } });
}
