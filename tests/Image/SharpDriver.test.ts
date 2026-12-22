/**
 * SharpDriver against real pixels, plus the always-runnable driver-level
 * guarantees (capability surface, missing dependency messaging, format
 * sniffing for containers whose headers other code cannot read).
 */

import { mkdtemp, writeFile, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { describe, it, expect, beforeAll } from 'vitest';
import { SharpDriver } from '@/Image/Drivers/SharpDriver';
import { ImageDriverUnavailableException } from '@/Image/Exceptions/ImageDriverUnavailableException';
import { ImageSizeExceededException } from '@/Image/Exceptions/ImageSizeExceededException';
import { InvalidImageSourceException } from '@/Image/Exceptions/InvalidImageSourceException';
import { ImageManager } from '@/Image/ImageManager';
import { detectInputFormat } from '@/Image/Support/detectFormat';
import { IMAGE_OUTPUT_FORMATS } from '@/Image/Types';
import { WITH_SHARP } from './support';

type SharpFactory = (input?: any, options?: any) => any;

let sharp: SharpFactory;

beforeAll(async () => {
  if (WITH_SHARP) {
    const mod: any = await import('sharp');
    sharp = (mod?.default?.default ?? mod?.default ?? mod) as SharpFactory;
  }
});

async function pixelAt(image: Buffer, x: number, y: number): Promise<number[]> {
  const raw = await sharp(image).removeAlpha().raw().toBuffer();
  const meta = await sharp(image).metadata();
  const offset = (y * meta.width + x) * meta.channels;

  return [raw[offset], raw[offset + 1], raw[offset + 2]];
}

describe('format sniffing (driver-free)', () => {
  it('recognises AVIF from its container brand', () => {
    const avif = Buffer.alloc(32);

    avif.writeUInt32BE(24, 0);
    avif.write('ftyp', 4, 'latin1');
    avif.write('avif', 8, 'latin1');
    avif.write('mif1', 16, 'latin1');

    expect(detectInputFormat(avif)).toBe('avif');
  });

  it('recognises TIFF from either endianness', () => {
    const little = Buffer.concat([Buffer.from('II*\u0000', 'latin1'), Buffer.alloc(8)]);
    const big = Buffer.concat([Buffer.from('MM\u0000*', 'latin1'), Buffer.alloc(8)]);

    expect(detectInputFormat(little)).toBe('tiff');
    expect(detectInputFormat(big)).toBe('tiff');
  });

  it('rejects empty and non-image sources', () => {
    expect(() => detectInputFormat(Buffer.alloc(0))).toThrow(/empty/);
    expect(() => detectInputFormat(Buffer.from('hello world hello'))).toThrow(InvalidImageSourceException);
  });
});

describe('SharpDriver contract surface (no package needed)', () => {
  it('claims the full format vocabulary and the registered transformations', () => {
    const driver = new SharpDriver();

    expect(driver.name).toBe('sharp');
    expect(driver.supports('resize')).toBe(true);
    expect(driver.supports('flipVertically')).toBe(true);
    expect(driver.supports('vignette')).toBe(false);
    expect(driver.supportedInputFormats).toEqual(expect.arrayContaining(['jpeg', 'png', 'webp', 'bmp']));
    expect(driver.supportedOutputFormats).toEqual(expect.arrayContaining(IMAGE_OUTPUT_FORMATS as string[]));
  });

  it('fails a missing sharp install with one actionable message (AC)', async () => {
    const manager = new ImageManager({ driver: 'broken' }).extend(
      'broken',
      () =>
        new SharpDriver({}, async () => {
          throw Object.assign(new Error("Cannot find module 'sharp'"), { code: 'MODULE_NOT_FOUND' });
        })
    );

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    let caught: unknown;

    try {
      await manager.from(png).toBuffer();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ImageDriverUnavailableException);

    const message = (caught as Error).message;

    expect(message).toMatch(/npm install sharp/);
    expect(message).toMatch(/"sharp" image driver requires the optional "sharp" package/);
    expect(message.split('\n')).toHaveLength(1); // one line, not a stack trace
    expect(message).not.toMatch(/at .*node_modules/);
    expect((caught as Error).cause).toBeDefined(); // the original resolution error stays available
  });
});

describe.runIf(WITH_SHARP)('SharpDriver with real sharp', () => {
  let png800: Buffer;
  let redTopLeft: Buffer;
  let exifJpeg: Buffer;
  let dir: string;

  beforeAll(async () => {
    png800 = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#2266aa' } })
      .png()
      .toBuffer();

    // a 16x12 image with a single red pixel at the top-left corner
    const raw = Buffer.alloc(16 * 12 * 3);
    for (let i = 0; i < 16 * 12; i++) {
      raw[i * 3] = 0;
      raw[i * 3 + 1] = 0;
      raw[i * 3 + 2] = 255;
    }
    raw[0] = 255;
    raw[1] = 0;
    raw[2] = 0;

    redTopLeft = await sharp(raw, { raw: { width: 16, height: 12, channels: 3 } })
      .png()
      .toBuffer();
    exifJpeg = await sharp({ create: { width: 80, height: 40, channels: 3, background: '#abcdef' } })
      .withMetadata({ orientation: 6, exif: { IFD0: { ImageDescription: 'orchestr-image-fixture' } } })
      .jpeg()
      .toBuffer();
    dir = await mkdtemp(join(tmpdir(), 'orchestr-sharp-'));
  });

  it('probes header metadata across formats without pixel work', async () => {
    const driver = new SharpDriver();

    const meta = await driver.probe(png800);

    expect(meta).toMatchObject({ width: 800, height: 600, format: 'png', mime: 'image/png' });

    const jpeg = await sharp(png800).jpeg().toBuffer();
    const webp = await sharp(png800).webp().toBuffer();
    const gif = await sharp(png800).gif().toBuffer();
    const avif = await sharp(png800).avif().toBuffer();
    const tiff = await sharp(png800).tiff().toBuffer();

    expect((await driver.probe(jpeg)).format).toBe('jpeg');
    expect((await driver.probe(webp)).format).toBe('webp');
    expect((await driver.probe(gif)).format).toBe('gif');
    expect((await driver.probe(avif)).format).toBe('avif');
    expect((await driver.probe(tiff)).format).toBe('tiff');
  });

  it('runs the acceptance chain on real pixels and returns the requested format (AC)', async () => {
    const image = new ImageManager().from(png800).resize(320, 240).cover(100, 100);

    const buffer = await image.toBuffer('webp', 80);
    const meta = await sharp(buffer).metadata();

    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(100);
    expect(meta.height).toBe(100);
  });

  it('accepts path, buffer and stream inputs alike (AC)', async () => {
    const manager = new ImageManager();
    const source = join(dir, 'photo.png');

    await writeFile(source, png800);

    const fromPath = await manager.from(source).cover(50, 50).toBuffer('jpeg');
    const fromBuffer = await manager.from(png800).cover(50, 50).toBuffer('jpeg');
    const fromStream = await manager
      .from(Readable.from([png800.subarray(0, 1000), png800.subarray(1000)]))
      .cover(50, 50)
      .toBuffer('jpeg');

    for (const [label, buffer] of [
      ['path', fromPath],
      ['buffer', fromBuffer],
      ['stream', fromStream],
    ] as const) {
      const meta = await sharp(buffer).metadata();

      expect(meta.format, label).toBe('jpeg');
      expect(meta.width, label).toBe(50);
    }

    const streamLoaded = await manager.from(Readable.from([png800])).loaded();

    expect(streamLoaded.width()).toBe(800);
    expect(streamLoaded.height()).toBe(600);
  });

  it('resize, scale, crop, cover and contain land on the right geometries', async () => {
    const manager = new ImageManager();
    const size = async (buffer: Buffer) => {
      const meta = await sharp(buffer).metadata();

      return [meta.width, meta.height];
    };

    expect(await size(await manager.from(png800).resize(320, 240).toBuffer())).toEqual([320, 240]);
    expect(await size(await manager.from(png800).resize(400).toBuffer())).toEqual([400, 300]);
    expect(await size(await manager.from(png800).scale(100, 100).toBuffer())).toEqual([100, 75]);
    expect(await size(await manager.from(png800).crop(400, 300, 0, 0).toBuffer())).toEqual([400, 300]);
    expect(await size(await manager.from(png800).cover(100, 100).toBuffer())).toEqual([100, 100]);
    expect(await size(await manager.from(png800).contain(400, 400, '#ffffff').toBuffer())).toEqual([400, 400]);

    // centred crop on the marker image keeps only the blue field
    const cropped = await manager.from(redTopLeft).crop(8, 6, 8, 6).toBuffer();

    expect(await pixelAt(cropped, 0, 0)).toEqual([0, 0, 255]);

    // contain pads with the background colour
    const padded = await manager.from(redTopLeft).contain(40, 40, '#ffffff').toBuffer();

    expect(await pixelAt(padded, 0, 0)).toEqual([255, 255, 255]);
  });

  it('orient applies EXIF, rotate turns, flips mirror, grayscale desaturates', async () => {
    const manager = new ImageManager();

    const oriented = await manager.from(exifJpeg).orient().toBuffer();
    const orientedMeta = await sharp(oriented).metadata();

    expect([orientedMeta.width, orientedMeta.height]).toEqual([40, 80]);

    const rotated = await manager.from(png800).rotate(90).toBuffer();
    const rotatedMeta = await sharp(rotated).metadata();

    expect([rotatedMeta.width, rotatedMeta.height]).toEqual([600, 800]);

    const flipH = await manager.from(redTopLeft).flipHorizontally().toBuffer();
    const flipV = await manager.from(redTopLeft).flipVertically().toBuffer();

    expect(await pixelAt(flipH, 15, 0)).toEqual([255, 0, 0]);
    expect(await pixelAt(flipV, 0, 11)).toEqual([255, 0, 0]);

    const gray = await manager.from(redTopLeft).grayscale().toBuffer();
    const px = await pixelAt(gray, 0, 0);

    expect(Math.abs(px[0] - px[1])).toBeLessThanOrEqual(1);
    expect(Math.abs(px[1] - px[2])).toBeLessThanOrEqual(1);
  });

  it('blur and sharpen alter pixels but never geometry', async () => {
    const manager = new ImageManager();
    const pattern = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#000' },
    })
      .composite([
        {
          input: await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } })
            .png()
            .toBuffer(),
          tile: true,
        },
      ])
      .png()
      .toBuffer();

    const blurred = await manager.from(pattern).blur(20).toBuffer();
    const sharpened = await manager.from(pattern).sharpen(5).toBuffer();

    expect((await sharp(blurred).metadata()).width).toBe(32);
    expect((await sharp(sharpened).metadata()).width).toBe(32);
    expect(blurred.equals(pattern)).toBe(false);
    expect(sharpened.equals(pattern)).toBe(false);
  });

  it('is order sensitive: resize-then-crop differs from crop-then-resize', async () => {
    const manager = new ImageManager();

    const a = await manager.from(png800).resize(320, 240).crop(100, 100, 0, 0).toBuffer();
    const b = await manager.from(png800).crop(100, 100, 0, 0).resize(320, 240).toBuffer();

    const metaA = await sharp(a).metadata();
    const metaB = await sharp(b).metadata();

    expect([metaA.width, metaA.height]).toEqual([100, 100]);
    expect([metaB.width, metaB.height]).toEqual([320, 240]);
  });

  it('converts formats and honours quality settings', async () => {
    const manager = new ImageManager();

    const asPng = await manager.from(png800).format('png').toBuffer();
    const asJpegLow = await manager.from(png800).toBuffer('jpeg', 20);
    const asJpegHigh = await manager.from(png800).toBuffer('jpeg', 95);
    const asWebp = await manager.from(png800).toBuffer('webp', 80);

    expect((await sharp(asPng).metadata()).format).toBe('png');
    expect((await sharp(asJpegLow).metadata()).format).toBe('jpeg');
    expect((await sharp(asWebp).metadata()).format).toBe('webp');
    expect(asJpegLow.length).toBeLessThan(asJpegHigh.length);
  });

  it('strips metadata by default and preserves it on request', async () => {
    const manager = new ImageManager();

    const stripped = await manager.from(exifJpeg).toBuffer();
    const strippedMeta = await sharp(stripped).metadata();

    expect(strippedMeta.exif).toBeUndefined();

    const preserved = await manager.from(exifJpeg).preserveMetadata().toBuffer();
    const preservedMeta = await sharp(preserved).metadata();

    expect(preservedMeta.exif).toBeDefined();
    expect(Buffer.from(preservedMeta.exif).toString('latin1')).toContain('orchestr-image-fixture');
  });

  it('saves files, builds data URLs and answers with decodable bytes', async () => {
    const manager = new ImageManager();
    const target = join(dir, 'thumb.webp');

    const savedPath = await manager.from(png800).cover(64, 64).format('webp').save(target);

    expect(savedPath).toBe(target);

    const saved = await readFile(target);
    const savedMeta = await sharp(saved).metadata();

    expect(savedMeta.format).toBe('webp');
    expect(savedMeta.width).toBe(64);

    const image = manager.from(png800).cover(64, 64).format('webp');
    const dataUrl = await image.toDataUrl();
    const decoded = Buffer.from(dataUrl.split(',')[1], 'base64');

    expect(dataUrl.startsWith('data:image/webp;base64,')).toBe(true);
    expect(decoded.equals(await image.toBuffer())).toBe(true);
  });

  it('refuses oversized images before decoding pixels (AC)', async () => {
    const big = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#123456' } })
      .png()
      .toBuffer();
    const manager = new ImageManager({ limits: { maxPixels: 1_000_000, maxInputBytes: 64 * 1024 * 1024 } });

    // buffer sources are refused the moment the handle is built, before any
    // driver sees them
    expect(() => manager.from(big)).toThrow(ImageSizeExceededException);
    expect(() => manager.from(big)).toThrow(/4000x3000/);

    // stream sources are refused when the consumed bytes are inspected, still
    // before any driver work
    await expect(manager.from(Readable.from([big])).toBuffer()).rejects.toThrow(ImageSizeExceededException);
    await expect(manager.from(Readable.from([big])).toBuffer()).rejects.toThrow(/4000x3000/);
  });

  it('refuses corrupt sources that carry a valid magic signature', async () => {
    const manager = new ImageManager();
    const truncated = png800.subarray(0, 120);

    await expect(manager.from(truncated).toBuffer()).rejects.toThrow(InvalidImageSourceException);
  });

  it('serves inline and download responses over the real encoded bytes', async () => {
    const manager = new ImageManager();
    const image = manager.from(png800).cover(32, 32).format('webp');

    const inline = await image.response('preview.webp');

    expect(inline.headers['Content-Type']).toBe('image/webp');
    expect((await sharp(inline.body).metadata()).width).toBe(32);

    const download = await image.download('preview.webp');

    expect(download.headers['Content-Disposition']).toBe('attachment; filename="preview.webp"');
    expect(download.body.equals(inline.body)).toBe(true);
  });
});
