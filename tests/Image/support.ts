/**
 * Test doubles and fixtures for the image component.
 *
 * The recording driver implements the public ImageDriver contract without any
 * native dependency, which is exactly the seam a GD/Imagick-style backend
 * would use: descriptor, pipeline, handle, and response tests run against it
 * even when sharp is not installed.
 */

import type { ImageDriver, ImageStep } from '@/Image/Contracts/ImageDriver';
import type { ImageOutputOptions } from '@/Image/ImageOutputOptions';
import type { ImageInputFormat, ImageMetadata, ImageOutputFormat } from '@/Image/Types';
import { IMAGE_INPUT_FORMATS, IMAGE_OUTPUT_FORMATS } from '@/Image/Types';

/**
 * True when the optional sharp peer dependency is resolvable; gates the
 * sharp-specific suites (descriptor/pipeline tests must always run)
 */
async function hasSharp(): Promise<boolean> {
  try {
    const mod: any = await import('sharp');
    return typeof (mod?.default?.default ?? mod?.default ?? mod) === 'function';
  } catch {
    return false;
  }
}

export const WITH_SHARP = await hasSharp();

/**
 * A PNG-shaped buffer with arbitrary header dimensions. Enough for magic-byte
 * format detection and dimension reads so plans can be exercised without a
 * real decoder.
 */
export function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);

  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 2; // truecolor

  return buf;
}

/**
 * A BMP-shaped buffer, used to prove "detected format the driver does not
 * read" fails cleanly
 */
export function fakeBmp(width = 100, height = 50): Buffer {
  const buf = Buffer.alloc(40);

  buf.write('BM', 0, 'latin1');
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);

  return buf;
}

export interface RecordingCall {
  steps: readonly ImageStep[];
  output: ImageOutputOptions;
  metadata: ImageMetadata;
}

/**
 * A second backend as the ticket demands: pure ImageDriver contract, records
 * exactly what the pipeline handed it and returns a marker buffer
 */
export class RecordingDriver implements ImageDriver {
  readonly name = 'recording';

  readonly supportedInputFormats: readonly ImageInputFormat[];
  readonly supportedOutputFormats: readonly ImageOutputFormat[];

  readonly calls: RecordingCall[] = [];

  probeCalls = 0;
  processCalls = 0;

  constructor(
    private readonly info: ImageMetadata = { width: 800, height: 600, format: 'png', mime: 'image/png' },
    private readonly unsupported: readonly string[] = [],
    formats: { inputs?: readonly ImageInputFormat[]; outputs?: readonly ImageOutputFormat[] } = {}
  ) {
    this.supportedInputFormats = formats.inputs ?? IMAGE_INPUT_FORMATS;
    this.supportedOutputFormats = formats.outputs ?? IMAGE_OUTPUT_FORMATS;
  }

  async probe(_input: Buffer): Promise<ImageMetadata> {
    this.probeCalls++;

    return { ...this.info };
  }

  supports(transformation: string): boolean {
    return !this.unsupported.includes(transformation);
  }

  async process(
    input: Buffer,
    steps: readonly ImageStep[],
    output: ImageOutputOptions,
    metadata: ImageMetadata
  ): Promise<Buffer> {
    this.processCalls++;
    this.calls.push({ steps, output, metadata });

    return Buffer.from(`encoded:${steps.map((step) => step.name).join('+')}`);
  }

  /** Transformation names, in the order the pipeline executed them */
  appliedNames(): string[] {
    return this.calls[this.calls.length - 1]?.steps.map((step) => step.name) ?? [];
  }
}

/**
 * A minimal fake of the Node ServerResponse surface the response writer uses
 */
export function fakeTransport() {
  return {
    statusCode: 0,
    headers: {} as Record<string, string>,
    ended: null as Buffer | string | null,
    endCount: 0,
    writableEnded: false,
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return this.headers[name.toLowerCase()];
    },
    end(data?: Buffer | string) {
      this.endCount++;
      this.ended = data ?? '';
      this.writableEnded = true;
    },
  };
}
