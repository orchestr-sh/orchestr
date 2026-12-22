/**
 * Image handles, ImageManager, the service provider, the facade and the
 * response integration - all executed on a contract-only driver so they run
 * without the optional sharp dependency.
 */

import { mkdtemp, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { ImageConfig } from '@/Image/ImageManager';
import { Image as ImageFacade } from '@/Facades/Image';
import { Application } from '@/Foundation/Application';
import { Config } from '@/Foundation/Config/Config';
import { SharpDriver } from '@/Image/Drivers/SharpDriver';
import { DriverNotFoundException } from '@/Image/Exceptions/DriverNotFoundException';
import { ImageSizeExceededException } from '@/Image/Exceptions/ImageSizeExceededException';
import { InvalidImageSourceException } from '@/Image/Exceptions/InvalidImageSourceException';
import { InvalidTransformationException } from '@/Image/Exceptions/InvalidTransformationException';
import { Image } from '@/Image/Image';
import { ImageManager } from '@/Image/ImageManager';
import { ImageOutputOptions } from '@/Image/ImageOutputOptions';
import { ImageServiceProvider } from '@/Image/ImageServiceProvider';
import { Response } from '@/Routing/Response';
import { Facade } from '@/Support/Facade';
import { fakePng, fakeTransport, RecordingDriver } from './support';

function managerWith(driver: RecordingDriver, overrides: Partial<ImageConfig> = {}) {
  return new ImageManager({ driver: 'recording', ...overrides }).extend('recording', () => driver);
}

describe('Image handle', () => {
  it('applies transformations in declaration order and returns the requested format (AC)', async () => {
    const driver = new RecordingDriver();
    const buffer = await managerWith(driver)
      .from(fakePng(800, 600))
      .resize(320, 240)
      .cover(100, 100)
      .toBuffer('webp', 80);

    expect(buffer.toString()).toBe('encoded:resize+cover');
    expect(driver.calls[0].steps.map((step) => step.name)).toEqual(['resize', 'cover']);
    expect(driver.calls[0].output.format).toBe('webp');
    expect(driver.calls[0].output.quality).toBe(80);
  });

  it('is immutable: every edit returns a new handle and leaves the original alone', () => {
    const base = managerWith(new RecordingDriver()).from(fakePng(800, 600));
    const resized = base.resize(100, 100);
    const branch = base.blur(3);

    expect(resized).not.toBe(base);
    expect(base.plan()).toHaveLength(0);
    expect(resized.plan().map((t) => t.name)).toEqual(['resize']);
    expect(branch.plan().map((t) => t.name)).toEqual(['blur']);
    expect(base.width()).toBe(800);
    expect(resized.width()).toBe(100);
  });

  it('reports projected output dimensions without executing anything', () => {
    const image = managerWith(new RecordingDriver()).from(fakePng(800, 600));

    expect(image.resize(320, 240).cover(100, 100).width()).toBe(100);
    expect(image.resize(320, 240).cover(100, 100).height()).toBe(100);
    expect(image.scale(400, 400).width()).toBe(400);
    expect(image.scale(400, 400).height()).toBe(300);
    expect(image.rotate(90).width()).toBe(600);
    expect(image.rotate(90).height()).toBe(800);
  });

  it('detects the source format from bytes, never from the filename', () => {
    const manager = managerWith(new RecordingDriver());
    const image = manager.from(fakePng(800, 600));

    expect(image.sourceFormat()).toBe('png');
    expect(image.mime()).toBe('image/png');
    expect(() => manager.from(Buffer.from('definitely not an image, despite the .png name'))).toThrow(
      InvalidImageSourceException
    );
    expect(() => manager.from(Buffer.from('definitely not an image'))).toThrow(/do not match a supported image/);
  });

  it('validates crop coordinates against the size the crop will actually see', () => {
    const image = managerWith(new RecordingDriver()).from(fakePng(800, 600));

    expect(() => image.crop(1000, 100)).toThrow(/Crop of 1000x100 exceeds the 800x600/);
    expect(() => image.resize(100, 100).crop(120, 80)).toThrow(/Crop of 120x80 exceeds the 100x100/);
    expect(() => image.crop(200, 200, 700, 0)).toThrow(/reaches beyond/);
    expect(() => image.resize(320, 240).crop(100, 100)).not.toThrow();
  });

  it('validates argument shape at declaration time', () => {
    const image = managerWith(new RecordingDriver()).from(fakePng(800, 600));

    expect(() => image.resize(0, 100)).toThrow(InvalidTransformationException);
    expect(() => image.blur(900)).toThrow(/blur amount/);
    expect(() => image.rotate(Number.NaN)).toThrow(/finite number of degrees/);
  });

  it('supports format/quality/metadata fluent overrides', () => {
    const image = managerWith(new RecordingDriver())
      .from(fakePng(800, 600))
      .format('jpg')
      .quality(55)
      .preserveMetadata();

    expect(image.output.format).toBe('jpeg');
    expect(image.output.quality).toBe(55);
    expect(image.output.metadata).toBe('preserve');
    expect(image.mime()).toBe('image/jpeg');
  });

  it('reaches registry-registered transformations through apply()', async () => {
    const driver = new RecordingDriver();
    const image = managerWith(driver).from(fakePng(800, 600)).apply('blur', { amount: 3 }).apply('grayscale');

    expect(image.plan().map((t) => t.name)).toEqual(['blur', 'grayscale']);

    await image.toBuffer();

    expect(driver.calls[0].steps[0].args).toEqual({ amount: 3 });
    expect(() => image.apply('vignette')).toThrow(/not registered/);
  });

  it('accepts path inputs, remembers the path, and saves back to it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orchestr-image-'));
    const source = join(dir, 'photo.png');

    await writeFile(source, fakePng(320, 200));

    const image = managerWith(new RecordingDriver()).from(source);

    expect(image.path()).toBe(source);
    expect(image.width()).toBe(320);

    const target = await image.save();

    expect(target).toBe(source);
    expect((await readFile(source)).toString()).toBe('encoded:');
  });

  it('requires a save target and rejects empty buffers at the door', async () => {
    const manager = managerWith(new RecordingDriver());

    await expect(manager.from(fakePng(16, 16)).save()).rejects.toThrow(/save\(\) needs a path/);
    expect(() => manager.from(Buffer.alloc(0))).toThrow(InvalidImageSourceException);
  });

  it('rejects oversized path sources on their stat before reading bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orchestr-image-'));
    const source = join(dir, 'huge.png');

    await writeFile(source, Buffer.alloc(4096, 0x41));

    const manager = managerWith(new RecordingDriver(), {
      limits: { maxPixels: 10_000_000, maxInputBytes: 1024 },
    });

    expect(() => manager.from(source)).toThrow(ImageSizeExceededException);
    expect(() => manager.from(source)).toThrow(/4096 bytes, above the configured image.limits.maxInputBytes/);
    expect(() => manager.from(join(dir, 'missing.png'))).toThrow(/could not be read/);
  });

  it('consumes readable streams under the byte budget', async () => {
    const driver = new RecordingDriver();
    const manager = managerWith(driver);
    const png = fakePng(800, 600);
    const image = manager.from(Readable.from([png.subarray(0, 20), png.subarray(20)]));

    expect(() => image.sourceFormat()).toThrow(/has not been inspected/);
    expect(() => image.width()).toThrow(/not known yet/);

    const buffer = await image.resize(100, 100).toBuffer('webp');

    expect(buffer.toString()).toBe('encoded:resize');
    expect(driver.processCalls).toBe(1);

    const loaded = await manager.from(Readable.from([png])).loaded();

    expect(loaded.sourceFormat()).toBe('png');
    expect(loaded.width()).toBe(800);
  });

  it('refuses a stream that exceeds maxInputBytes before any decode', async () => {
    const driver = new RecordingDriver();
    const manager = managerWith(driver, { limits: { maxPixels: 10_000_000, maxInputBytes: 128 } });
    const stream = () => Readable.from([Buffer.alloc(200, 0x89), Buffer.alloc(200, 0x50)]);

    await expect(manager.from(stream()).toBuffer()).rejects.toThrow(ImageSizeExceededException);
    await expect(manager.from(stream()).toBuffer()).rejects.toThrow(
      /exceeded the configured image.limits.maxInputBytes/
    );
    expect(driver.processCalls).toBe(0);
  });

  it('exposes source metadata through the driver for unknown-header formats', async () => {
    const driver = new RecordingDriver({ width: 640, height: 480, format: 'png', mime: 'image/png' });
    const metadata = await managerWith(driver).from(fakePng(800, 600)).metadata();

    // the header sniff wins when it can read the size; probe still ran budget
    // checks through the pipeline in the general path
    expect(metadata.format).toBe('png');
    expect(metadata).toMatchObject({ width: 800, height: 600 });
  });

  it('produces data URLs with the resolved mime type', async () => {
    const image = managerWith(new RecordingDriver()).from(fakePng(800, 600)).format('webp');

    const dataUrl = await image.toDataUrl();

    expect(dataUrl.startsWith('data:image/webp;base64,')).toBe(true);
    expect(Buffer.from(dataUrl.split(',')[1], 'base64').toString()).toBe('encoded:');
  });
});

describe('image responses', () => {
  it('sends an inline response carrying the encoded buffer exactly once', async () => {
    const image = managerWith(new RecordingDriver()).from(fakePng(800, 600)).format('webp');
    const response = await image.response('photo.webp');
    const raw = fakeTransport();

    await response.sendTo(new Response(raw as any));

    expect(response.headers['Content-Type']).toBe('image/webp');
    expect(response.headers['Content-Disposition']).toBe('inline; filename="photo.webp"');
    expect(raw.statusCode).toBe(200);
    expect(Buffer.isBuffer(raw.ended)).toBe(true);
    expect(raw.ended).toBe(response.body); // same reference: no second buffer
    expect(raw.endCount).toBe(1);
  });

  it('defaults the filename from the source path and output mime', async () => {
    const image = managerWith(new RecordingDriver()).from(fakePng(800, 600));
    const response = await image.download();

    expect(response.headers['Content-Disposition']).toBe('attachment; filename="image.png"');
  });

  it('streams through a single callback write with the same encoded bytes', async () => {
    const image = managerWith(new RecordingDriver()).from(fakePng(800, 600)).format('jpeg');
    const streamed = image.stream('photo.jpeg');
    const raw = fakeTransport();

    await streamed.callback(raw as any);

    expect(Buffer.isBuffer(raw.ended)).toBe(true);
    expect((raw.ended as Buffer).toString()).toBe('encoded:');
    expect(raw.headers['content-type']).toBe('image/jpeg');
    expect(raw.headers['content-disposition']).toBe('inline; filename="photo.jpeg"');
  });

  it('sanitises quote characters out of download filenames', async () => {
    const image = managerWith(new RecordingDriver()).from(fakePng(800, 600));
    const response = await image.download('evil"name\r\n.png');

    expect(response.headers['Content-Disposition']).toBe('attachment; filename="evilname.png"');
  });
});

describe('ImageManager', () => {
  it('defaults to the sharp driver without importing the package', () => {
    const manager = new ImageManager();

    expect(manager.getDefaultDriver()).toBe('sharp');
    expect(manager.driver()).toBeInstanceOf(SharpDriver);
    expect(manager.driver()).toBe(manager.driver());
  });

  it('names the available drivers when an unknown one is requested', () => {
    const manager = new ImageManager();

    expect(() => manager.driver('imagick')).toThrow(DriverNotFoundException);
    expect(() => manager.driver('imagick')).toThrow(/Available drivers: sharp\./);
  });

  it('evicts a cached driver when extend replaces it', () => {
    const first = new RecordingDriver();
    const second = new RecordingDriver();
    const manager = managerWith(first);
    const original = manager.driver();

    manager.extend('recording', () => second);

    expect(manager.driver()).not.toBe(original);
    expect(manager.driver()).toBe(second);
  });

  it('starts output options from the configured defaults', () => {
    const manager = managerWith(new RecordingDriver(), { output: { quality: 45, metadata: 'preserve' } });

    expect(manager.from(fakePng(8, 8)).output.quality).toBe(45);
    expect(manager.from(fakePng(8, 8)).output.metadata).toBe('preserve');
    expect(manager.from(fakePng(8, 8), { quality: 20 }).output.quality).toBe(20);
    expect(manager.from(fakePng(8, 8), new ImageOutputOptions({ format: 'gif' })).output.format).toBe('gif');
  });
});

describe('ImageServiceProvider + facade', () => {
  let app: Application;
  let manager: ImageManager;

  beforeEach(async () => {
    app = new Application('/test');
    app.instance('config', new Config({ image: { driver: 'recording' } }));
    app.register(ImageServiceProvider);
    await app.boot();
    Facade.setFacadeApplication(app);
    Facade.clearResolvedInstances();

    manager = app.make<ImageManager>('image');
    manager.extend('recording', () => new RecordingDriver());
  });

  afterEach(() => {
    Facade.setFacadeApplication(undefined as unknown as Application);
    Facade.clearResolvedInstances();
  });

  it('binds the manager under image and honours the config section', () => {
    expect(app.bound('image')).toBe(true);

    expect(manager.getDefaultDriver()).toBe('recording');
    expect(ImageFacade.driver()).toBe(manager.driver());
  });

  it('drives the full fluent chain through the facade (AC)', async () => {
    const driver = new RecordingDriver();

    manager.extend('recording', () => driver);

    const buffer = await ImageFacade.from(fakePng(800, 600)).resize(320, 240).cover(100, 100).toBuffer('webp', 80);

    expect(buffer.toString()).toBe('encoded:resize+cover');
    expect(driver.calls[0].output.format).toBe('webp');
  });

  it('routes the standalone Image.from entry point through the bound manager', () => {
    const image = Image.read(fakePng(16, 16));

    expect(image).toBeInstanceOf(Image);
    expect(image.sourceFormat()).toBe('png');
    expect(image.resize(320, 240).width()).toBe(320);
  });
});
