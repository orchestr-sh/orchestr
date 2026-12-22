/**
 * ImagePipeline - the ordered, driver-agnostic execution plan
 *
 * The pipeline owns everything that is not backend-specific: it sniffs the
 * source format from magic bytes, holds the memory budget (byte and pixel
 * ceilings enforced on header metadata *before* any decoding), projects the
 * dimensions through each step so crop coordinates are validated against the
 * size they will actually see, checks the driver supports every transformation
 * and the requested output format, and only then hands resolved steps to the
 * driver. Image and the drivers both depend on this seam, never on each
 * other's internals.
 *
 * Laravel: the execution path through Illuminate\Image\Image + driver.
 */

import { imageDimensions } from '@/Support/Mimes';
import type { ImageDriver, ImageStep } from './Contracts/ImageDriver';
import type { ImageOutputOptions } from './ImageOutputOptions';
import type { ImageTransformation } from './Transformations/ImageTransformation';
import type { ImageInputFormat, ImageMetadata, ImageSize } from './Types';
import { ImageSizeExceededException } from './Exceptions/ImageSizeExceededException';
import { InvalidImageSourceException } from './Exceptions/InvalidImageSourceException';
import { InvalidOutputOptionsException } from './Exceptions/InvalidOutputOptionsException';
import { UnsupportedTransformationException } from './Exceptions/UnsupportedTransformationException';
import { detectInputFormat } from './Support/detectFormat';

/**
 * Memory guards for accepting an image
 */
export interface ImageLimits {
  /** Maximum width x height of an accepted source image */
  maxPixels: number;
  /** Maximum encoded bytes read from a path, buffer or stream */
  maxInputBytes: number;
}

/**
 * Defaults mirror sharp's own limitInputPixels (0x3FFF x 0x3FFF) for the pixel
 * budget and 32 MiB for encoded bytes, both overridable through the `image`
 * config section
 */
export const IMAGE_LIMIT_DEFAULTS: ImageLimits = {
  maxPixels: 0x3fff * 0x3fff,
  maxInputBytes: 32 * 1024 * 1024,
};

export class ImagePipeline {
  public readonly driver: ImageDriver;
  public readonly output: ImageOutputOptions;
  public readonly limits: ImageLimits;

  constructor(driver: ImageDriver, output: ImageOutputOptions, limits: ImageLimits = IMAGE_LIMIT_DEFAULTS) {
    this.driver = driver;
    this.output = output;
    this.limits = { ...IMAGE_LIMIT_DEFAULTS, ...limits };
  }

  /**
   * Validate the raw source against the memory budget and return its header
   * metadata without decoding pixels
   */
  async inspect(input: Buffer): Promise<ImageMetadata> {
    if (input.byteLength > this.limits.maxInputBytes) {
      throw new ImageSizeExceededException(
        `The image source is ${input.byteLength} bytes, above the configured image.limits.maxInputBytes ` +
          `budget of ${this.limits.maxInputBytes} bytes.`
      );
    }

    const format = detectInputFormat(input);

    if (!this.driver.supportedInputFormats.includes(format)) {
      throw new InvalidImageSourceException(
        `The "${this.driver.name}" image driver cannot read ${format} images. ` +
          `Supported formats: ${this.driver.supportedInputFormats.join(', ')}.`
      );
    }

    // Header-level dimensions are readable for the common formats without
    // involving a driver, so the cheapest guard runs first
    const header = imageDimensions(input);

    if (header !== null) {
      this.assertPixelBudget(header, format);
    }

    const metadata = await this.driver.probe(input);

    this.assertPixelBudget(metadata, metadata.format);

    return metadata;
  }

  /**
   * Run the transformations, in declaration order, against the driver and
   * return the encoded output
   */
  async run(input: Buffer, transformations: readonly ImageTransformation[]): Promise<Buffer> {
    const metadata = await this.inspect(input);

    if (this.output.format !== null && !this.driver.supportedOutputFormats.includes(this.output.format)) {
      throw new InvalidOutputOptionsException(
        `The "${this.driver.name}" image driver cannot encode ${this.output.format} images. ` +
          `Supported formats: ${this.driver.supportedOutputFormats.join(', ')}.`
      );
    }

    const steps: ImageStep[] = [];
    let size: ImageSize = { width: metadata.width, height: metadata.height };

    for (const transformation of transformations) {
      if (!this.driver.supports(transformation.name)) {
        throw new UnsupportedTransformationException(this.driver.name, transformation.name);
      }

      // Positional checks (crop coordinates) see the dimensions the step will
      // actually receive, thanks to the projection walk
      transformation.validate(size);
      steps.push(Object.freeze({ name: transformation.name, args: transformation.args, size }));
      size = transformation.project(size);
    }

    return this.driver.process(input, steps, this.output, metadata);
  }

  /**
   * Reject an image whose width x height exceeds the configured budget before
   * it can allocate a frame buffer
   */
  protected assertPixelBudget(size: ImageSize, format: ImageInputFormat): void {
    const pixels = size.width * size.height;

    if (pixels > this.limits.maxPixels) {
      throw new ImageSizeExceededException(
        `The ${format} image (${size.width}x${size.height}, ${pixels} pixels) exceeds the configured ` +
          `image.limits.maxPixels budget of ${this.limits.maxPixels} pixels. ` +
          'Raise the limit in the image configuration if the source is trusted.'
      );
    }
  }
}
