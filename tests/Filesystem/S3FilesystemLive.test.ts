/**
 * S3FilesystemAdapter against a live S3-compatible service.
 *
 * Skipped unless every required ORCHESTR_S3_* variable is set, because it
 * talks to a real bucket and needs the optional AWS SDK packages:
 *
 *   npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
 *
 *   ORCHESTR_S3_BUCKET=my-bucket \
 *   ORCHESTR_S3_KEY=... ORCHESTR_S3_SECRET=... \
 *   ORCHESTR_S3_REGION=auto \
 *   ORCHESTR_S3_ENDPOINT=https://account.r2.cloudflarestorage.com \
 *   ORCHESTR_S3_USE_PATH_STYLE=1 \
 *   vitest run tests/Filesystem/S3FilesystemLive.test.ts
 *
 * Everything lands under a unique test prefix and is cleaned up again.
 */

import { Readable } from 'stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3FilesystemAdapter } from '@/Filesystem/S3FilesystemAdapter';
import { Str } from '@/Support/Str';

const bucket = process.env.ORCHESTR_S3_BUCKET ?? '';
const key = process.env.ORCHESTR_S3_KEY ?? '';
const secret = process.env.ORCHESTR_S3_SECRET ?? '';

const live = bucket !== '' && key !== '' && secret !== '';

const adapterConfig = {
  bucket,
  key,
  secret,
  token: process.env.ORCHESTR_S3_TOKEN || undefined,
  region: process.env.ORCHESTR_S3_REGION || 'us-east-1',
  endpoint: process.env.ORCHESTR_S3_ENDPOINT || undefined,
  usePathStyleEndpoint: /^(1|true)$/i.test(process.env.ORCHESTR_S3_USE_PATH_STYLE ?? ''),
  visibility: 'private' as const,
};

describe.skipIf(!live)('S3FilesystemAdapter against a live service', () => {
  const root = `orchestr-tests/${Str.random(10)}`;

  let adapter: S3FilesystemAdapter;

  beforeAll(() => {
    adapter = new S3FilesystemAdapter({ ...adapterConfig, root });
  });

  afterAll(async () => {
    await adapter.deleteDirectory('');
  });

  it('round-trips buffers, strings and streams', async () => {
    await adapter.put('notes/hello.txt', 'Hello S3');
    expect((await adapter.get('notes/hello.txt'))?.toString()).toBe('Hello S3');

    await adapter.put('notes/stream.txt', Readable.from(Buffer.from('streamed')));
    expect((await adapter.get('notes/stream.txt'))?.toString()).toBe('streamed');

    expect(await adapter.exists('notes/hello.txt')).toBe(true);
    expect(await adapter.missing('notes/ghost.txt')).toBe(true);
    expect(await adapter.size('notes/hello.txt')).toBe('Hello S3'.length);
    expect(await adapter.lastModified('notes/hello.txt')).toBeGreaterThan(0);
    expect(await adapter.mimeType('notes/hello.txt')).toBe('text/plain');
    expect(await adapter.checksum('notes/hello.txt')).toBeTruthy();
  });

  it('copies, moves, lists and deletes', async () => {
    await adapter.put('docs/a.md', 'a');
    await adapter.put('docs/deep/b.md', 'b');

    expect(await adapter.copy('docs/a.md', 'docs/copy.md')).toBe(true);
    expect(await adapter.move('docs/copy.md', 'docs/moved.md')).toBe(true);

    expect(await adapter.listFiles('', true)).toEqual(
      expect.arrayContaining(['docs/a.md', 'docs/deep/b.md', 'docs/moved.md'])
    );
    expect(await adapter.listDirectories('', false)).toContain('docs');

    expect(await adapter.delete('docs/a.md')).toBe(true);
    expect(await adapter.deleteDirectory('docs/deep')).toBe(true);
    expect(await adapter.missing('docs/deep/b.md')).toBe(true);
  });

  it('creates temporary urls that expire', async () => {
    await adapter.put('private/file.bin', 'x');

    const url = await adapter.temporaryUrl('private/file.bin', 60);

    expect(url).toContain('X-Amz-Signature=');
    expect(url).toContain('X-Amz-Expires=60');

    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('x');
  });
});
