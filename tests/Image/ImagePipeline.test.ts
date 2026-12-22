/**
 * ImagePipeline - ordering, budget guards and driver-capability checks
 *
 * Everything here runs against the RecordingDriver (a second backend written
 * only against the public contract), so the pipeline guarantees hold without
 * sharp present.
 */

import { describe, it, expect } from 'vitest';
import type { ImageLimits } from '@/Image/ImagePipeline';
import { ImageSizeExceededException } from '@/Image/Exceptions/ImageSizeExceededException';
import { InvalidImageSourceException } from '@/Image/Exceptions/InvalidImageSourceException';
import { InvalidOutputOptionsException } from '@/Image/Exceptions/InvalidOutputOptionsException';
import { UnsupportedTransformationException } from '@/Image/Exceptions/UnsupportedTransformationException';
import { ImageOutputOptions } from '@/Image/ImageOutputOptions';
import { ImagePipeline } from '@/Image/ImagePipeline';
import {
  BlurTransformation,
  CoverTransformation,
  CropTransformation,
  GrayscaleTransformation,
  ResizeTransformation,
  RotateTransformation,
  ScaleTransformation,
} from '@/Image/Transformations';
import { fakeBmp, fakePng, RecordingDriver } from './support';

const LOOSE_LIMITS: ImageLimits = { maxPixels: 100_000_000, maxInputBytes: 10 * 1024 * 1024 };

function pipelineFor(driver: RecordingDriver, output?: ImageOutputOptions, limits: ImageLimits = LOOSE_LIMITS) {
  return new ImagePipeline(driver, output ?? new ImageOutputOptions(), limits);
}

describe('ImagePipeline', () => {
  it('hands the driver every transformation in declaration order (AC)', async () => {
    const driver = new RecordingDriver();
    const plan = [
      new ResizeTransformation(320, 240),
      new CoverTransformation(100, 100, 'top'),
      new GrayscaleTransformation(),
      new BlurTransformation(4),
      new CropTransformation(50, 50, 10, 10),
    ];

    const result = await pipelineFor(driver).run(fakePng(800, 600), plan);

    expect(driver.appliedNames()).toEqual(['resize', 'cover', 'grayscale', 'blur', 'crop']);
    expect(result.toString()).toBe('encoded:resize+cover+grayscale+blur+crop');
  });

  it('reordering the descriptors changes what the driver receives', async () => {
    const driver = new RecordingDriver();

    await pipelineFor(driver).run(fakePng(800, 600), [new ResizeTransformation(320, 240), new BlurTransformation(2)]);
    await pipelineFor(driver).run(fakePng(800, 600), [new BlurTransformation(2), new ResizeTransformation(320, 240)]);

    expect(driver.calls[0].steps.map((s) => s.name)).toEqual(['resize', 'blur']);
    expect(driver.calls[1].steps.map((s) => s.name)).toEqual(['blur', 'resize']);
  });

  it('gives each step the dimensions entering it, projected through the plan', async () => {
    const driver = new RecordingDriver({ width: 800, height: 600, format: 'png', mime: 'image/png' });

    await pipelineFor(driver).run(fakePng(800, 600), [
      new ResizeTransformation(320, 240),
      new ScaleTransformation(160, 160),
      new CropTransformation(80, 60),
    ]);

    const [resize, scale, crop] = driver.calls[0].steps;

    expect(resize.size).toEqual({ width: 800, height: 600 });
    expect(scale.size).toEqual({ width: 320, height: 240 });
    expect(crop.size).toEqual({ width: 160, height: 120 });
  });

  it('carries frozen descriptor args and the output contract to the driver', async () => {
    const driver = new RecordingDriver();
    const output = new ImageOutputOptions({ format: 'webp', quality: 80, metadata: 'preserve' });

    await pipelineFor(driver, output).run(fakePng(800, 600), [new RotateTransformation(90)]);

    const call = driver.calls[0];

    expect(call.steps[0].name).toBe('rotate');
    expect(call.steps[0].args).toEqual({ degrees: 90, background: 'transparent' });
    expect(Object.isFrozen(call.steps[0])).toBe(true);
    expect(call.output.format).toBe('webp');
    expect(call.metadata.format).toBe('png');
  });

  it('validates crop coordinates against the projected size, not the source', async () => {
    const driver = new RecordingDriver();
    const pipeline = pipelineFor(driver);

    // 800x600 -> resize to 100x100 -> the 120-wide crop no longer fits
    await expect(
      pipeline.run(fakePng(800, 600), [new ResizeTransformation(100, 100), new CropTransformation(120, 80)])
    ).rejects.toThrow(/Crop of 120x80 exceeds the 100x100/);

    expect(driver.processCalls).toBe(0);
  });

  it('rejects transformations the resolved driver does not implement', async () => {
    const driver = new RecordingDriver(undefined, ['blur']);
    const pipeline = pipelineFor(driver);

    await expect(pipeline.run(fakePng(800, 600), [new BlurTransformation(6)])).rejects.toThrow(
      UnsupportedTransformationException
    );
    await expect(pipeline.run(fakePng(800, 600), [new BlurTransformation(6)])).rejects.toThrow(
      'The "recording" image driver does not support the [blur] transformation.'
    );

    expect(driver.processCalls).toBe(0);
  });

  it('rejects output formats the driver cannot encode before processing', async () => {
    const driver = new RecordingDriver(undefined, [], { outputs: ['png'] });
    const pipeline = pipelineFor(driver, new ImageOutputOptions({ format: 'avif' }));

    await expect(pipeline.run(fakePng(800, 600), [])).rejects.toThrow(InvalidOutputOptionsException);
    await expect(pipeline.run(fakePng(800, 600), [])).rejects.toThrow(/cannot encode avif images/);
    expect(driver.processCalls).toBe(0);
  });
});

describe('ImagePipeline memory guards', () => {
  it('refuses non-image bytes before ever consulting the driver', async () => {
    const driver = new RecordingDriver();
    const pipeline = pipelineFor(driver);

    await expect(pipeline.run(Buffer.from('just a text file, renamed photo.png'), [])).rejects.toThrow(
      InvalidImageSourceException
    );
    await expect(pipeline.run(Buffer.alloc(0), [])).rejects.toThrow(/empty/);

    expect(driver.probeCalls).toBe(0);
    expect(driver.processCalls).toBe(0);
  });

  it('refuses image formats the driver cannot read', async () => {
    const driver = new RecordingDriver(undefined, [], { inputs: ['png'] });
    const pipeline = pipelineFor(driver);

    await expect(pipeline.run(fakeBmp(), [])).rejects.toThrow(/cannot read bmp images. Supported formats: png/);
    expect(driver.probeCalls).toBe(0);
  });

  it('enforces the pixel budget on header dimensions without decoding', async () => {
    const driver = new RecordingDriver();
    const pipeline = pipelineFor(driver, undefined, { maxPixels: 100, maxInputBytes: LOOSE_LIMITS.maxInputBytes });

    await expect(pipeline.run(fakePng(800, 600), [])).rejects.toThrow(ImageSizeExceededException);
    await expect(pipeline.run(fakePng(800, 600), [])).rejects.toThrow(/480000 pixels/);

    expect(driver.probeCalls).toBe(0);
    expect(driver.processCalls).toBe(0);
  });

  it('enforces the pixel budget on driver-reported dimensions too', async () => {
    // AVIF-style headers hide the size from the cheap sniff; the probe result
    // is guarded as well, before any processing
    const driver = new RecordingDriver({ width: 90_000, height: 90_000, format: 'png', mime: 'image/png' });
    const pipeline = new ImagePipeline(driver, new ImageOutputOptions(), {
      maxPixels: 100_000_000,
      maxInputBytes: LOOSE_LIMITS.maxInputBytes,
    });

    await expect(pipeline.run(fakePng(800, 600), [])).rejects.toThrow(ImageSizeExceededException);

    expect(driver.probeCalls).toBe(1);
    expect(driver.processCalls).toBe(0);
  });

  it('enforces the encoded-byte budget before sniffing even starts', async () => {
    const driver = new RecordingDriver();
    const pipeline = pipelineFor(driver, undefined, { maxPixels: LOOSE_LIMITS.maxPixels, maxInputBytes: 16 });

    await expect(pipeline.run(Buffer.alloc(64, 0x41), [])).rejects.toThrow(/64 bytes, above the configured/);
    expect(driver.probeCalls).toBe(0);
  });
});
