/**
 * File contents helpers
 *
 * Adapters accept strings, Buffers and readable streams interchangeably.
 * These helpers fold any of those shapes - including the SDK "stream
 * mixin" bodies S3 responses carry - into the concrete representation an
 * operation needs.
 */

import { Readable } from 'stream';
import type { FileContents } from '../Contracts/FilesystemAdapter';

/**
 * Buffer for any accepted contents shape (strings and Buffers pass through,
 * streams are collected)
 */
export async function contentsToBuffer(contents: FileContents): Promise<Buffer> {
  if (Buffer.isBuffer(contents)) {
    return contents;
  }

  if (typeof contents === 'string') {
    return Buffer.from(contents);
  }

  return streamToBuffer(contents);
}

/**
 * Node readable stream for an S3 response body: plain Node streams pass
 * through, web streams are adopted, buffers/strings/iterables are replayed,
 * and SDK stream mixins (transformToUint8Array / transformToString) are
 * read into a one-shot stream
 */
export async function toNodeReadable(body: unknown): Promise<Readable> {
  if (body instanceof Readable) {
    return body;
  }

  if (body === undefined || body === null) {
    return Readable.from(Buffer.alloc(0));
  }

  if (Buffer.isBuffer(body) || typeof body === 'string') {
    return Readable.from(Buffer.from(body as Buffer | string));
  }

  const candidate = body as any;

  if (typeof candidate.transformToUint8Array === 'function') {
    return Readable.from(Buffer.from(await candidate.transformToUint8Array()));
  }

  if (typeof candidate.transformToBuffer === 'function') {
    return Readable.from(Buffer.from(await candidate.transformToBuffer()));
  }

  if (typeof candidate.getReader === 'function') {
    return Readable.fromWeb(candidate as ReadableStream<Uint8Array>);
  }

  if (Symbol.asyncIterator in candidate || Symbol.iterator in candidate) {
    return Readable.from(candidate as AsyncIterable<Uint8Array>);
  }

  throw new TypeError('The storage provider returned a response body that is not a readable stream.');
}

/**
 * Buffer for an S3 response body, whatever shape the provider runtime
 * hands back (SDK stream mixin, Node or web stream, Buffer or string)
 */
export async function bodyToBuffer(body: unknown): Promise<Buffer> {
  if (body === undefined || body === null) {
    return Buffer.alloc(0);
  }

  if (Buffer.isBuffer(body)) {
    return body;
  }

  if (typeof body === 'string') {
    return Buffer.from(body);
  }

  const candidate = body as any;

  if (typeof candidate.transformToUint8Array === 'function') {
    return Buffer.from(await candidate.transformToUint8Array());
  }

  if (typeof candidate.transformToBuffer === 'function') {
    return Buffer.from(await candidate.transformToBuffer());
  }

  return streamToBuffer(await toNodeReadable(body));
}

async function streamToBuffer(stream: Readable | NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];

  for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks);
}
