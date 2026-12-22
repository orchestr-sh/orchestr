/**
 * Image - the fluent, immutable handle to one image plus its edit plan
 *
 * Laravel: Illuminate\Image\Image. Transformations are recorded as immutable
 * descriptors in declaration order and executed lazily by ImagePipeline when
 * output is requested, which is what lets the pipeline enforce the memory
 * budget and coordinate validation before any pixels are decoded. Every edit
 * method returns a new handle, so a half-finished plan can be branched safely,
 * and the AC chain `Image.from(path).resize(320, 240).cover(100, 100).toBuffer('webp', 80)`
 * reads like Laravel's.
 */

import { readFileSync, statSync } from 'fs';
import { writeFile } from 'fs/promises';
import { basename } from 'path';
import { Readable } from 'stream';
import { StreamedResponse } from '@/Routing/Responses';
import { imageDimensions } from '@/Support/Mimes';
import type { ImageDriver } from './Contracts/ImageDriver';
import type { ImageOutputOptionsInput } from './ImageOutputOptions';
import type { ImageLimits } from './ImagePipeline';
import type { CoverPosition } from './Support/validate';
import type { ImageTransformation } from './Transformations/ImageTransformation';
import type { ImageFormatName, ImageInputFormat, ImageMetadata, ImageSize } from './Types';
import { ImageSizeExceededException } from './Exceptions/ImageSizeExceededException';
import { InvalidImageSourceException } from './Exceptions/InvalidImageSourceException';
import { defaultImageManager } from './ImageManager';
import { ImageOutputOptions } from './ImageOutputOptions';
import { ImagePipeline } from './ImagePipeline';
import { ImageResponse } from './ImageResponse';
import { detectInputFormat } from './Support/detectFormat';
import { createTransformation } from './Transformations';
import {
  BlurTransformation,
  ContainTransformation,
  CoverTransformation,
  CropTransformation,
  FlipHorizontallyTransformation,
  FlipVerticallyTransformation,
  GrayscaleTransformation,
  OrientTransformation,
  ResizeTransformation,
  RotateTransformation,
  ScaleTransformation,
  SharpenTransformation,
} from './Transformations';
import { IMAGE_MIME_TYPES } from './Types';

/** File paths, decoded bytes, and readable streams all feed `Image.from` */
export type ImageInput = string | Buffer | Readable;

export interface ImageHandleOptions {
  /** Driver that will execute the plan */
  driver: ImageDriver;
  /** Memory budget for this handle */
  limits: ImageLimits;
  /** Output encoding contract */
  output: ImageOutputOptions;
  /** Path, buffer or stream the image was read from */
  input: ImageInput;
  /** Already-recorded transformations (set by cloned handles) */
  transformations?: readonly ImageTransformation[];
}

function toOverrides(
  formatOrOptions?: ImageFormatName | ImageOutputOptionsInput | null,
  quality?: number
): ImageOutputOptionsInput {
  if (typeof formatOrOptions === 'string') {
    return quality === undefined ? { format: formatOrOptions } : { format: formatOrOptions, quality };
  }

  if (formatOrOptions !== null && formatOrOptions !== undefined) {
    return formatOrOptions;
  }

  return quality === undefined ? {} : { quality };
}

/**
 * Quote-free, control-character-free filename for response headers
 */
function sanitizeFilename(name: string): string {
  return name.replace(/["\r\n]/g, '').trim() || 'image';
}

export class Image {
  public readonly driver: ImageDriver;
  public readonly limits: ImageLimits;
  public readonly output: ImageOutputOptions;

  protected readonly buffer: Buffer | null;
  protected readonly sourceStream: Readable | null;
  protected readonly sourcePath: string | null;

  /** Format detected from the source bytes; null until a stream is consumed */
  protected readonly inputFormat: ImageInputFormat | null;

  /** Source dimensions from header bytes; null when unknown/deferred */
  protected readonly sourceSize: ImageSize | null;

  protected readonly transformationsList: readonly ImageTransformation[];

  protected loading: Promise<Image> | null = null;

  constructor(options: ImageHandleOptions) {
    this.driver = options.driver;
    this.limits = options.limits;
    this.output = ImageOutputOptions.from(options.output);
    this.transformationsList = Object.freeze([...(options.transformations ?? [])]);

    if (typeof options.input === 'string') {
      this.sourcePath = options.input;
      this.buffer = Image.readPath(options.input, options.limits);
      this.sourceStream = null;
    } else if (Buffer.isBuffer(options.input)) {
      this.sourcePath = null;
      this.buffer = options.input;
      this.sourceStream = null;
    } else if (options.input instanceof Readable) {
      this.sourcePath = null;
      this.buffer = null;
      this.sourceStream = options.input;
    } else {
      throw new InvalidImageSourceException(
        `Image sources must be a file path, Buffer or readable stream, received ${typeof options.input}.`
      );
    }

    // Bytes are inspected the moment they are in hand - the filename never
    // decides what the pipeline believes the source is - and the memory
    // budget applies to in-hand buffers just like it applies to path stats
    if (this.buffer !== null) {
      if (this.buffer.byteLength > options.limits.maxInputBytes) {
        throw new ImageSizeExceededException(
          `The image source is ${this.buffer.byteLength} bytes, above the configured image.limits.maxInputBytes ` +
            `budget of ${options.limits.maxInputBytes} bytes.`
        );
      }

      this.inputFormat = detectInputFormat(this.buffer);
      this.sourceSize = imageDimensions(this.buffer);

      if (this.sourceSize !== null && this.sourceSize.width * this.sourceSize.height > options.limits.maxPixels) {
        throw new ImageSizeExceededException(
          `The image source is ${this.sourceSize.width}x${this.sourceSize.height}, above the configured ` +
            `image.limits.maxPixels budget of ${options.limits.maxPixels} pixels.`
        );
      }
    } else {
      this.inputFormat = null;
      this.sourceSize = null;
    }
  }

  // ==================== Entry points ====================

  /**
   * Start an image handle from a path, Buffer or readable stream
   * Laravel: Image::read()
   */
  static from(input: ImageInput, options?: ImageOutputOptionsInput): Image {
    return defaultImageManager().from(input, options);
  }

  /**
   * Alias of `Image.from` keeping the Laravel facade verb available on the
   * class itself
   */
  static read(input: ImageInput, options?: ImageOutputOptionsInput): Image {
    return Image.from(input, options);
  }

  // ==================== Transformation methods ====================

  /**
   * Stretch to the given dimensions (one-sided keeps the aspect ratio)
   * Laravel: Image::resize()
   */
  resize(width?: number | null, height?: number | null): Image {
    return this.withTransformation(new ResizeTransformation(width, height));
  }

  /**
   * Fit inside the given box, aspect ratio preserved, no cropping
   * Laravel: Image::scale()
   */
  scale(width: number, height: number): Image {
    return this.withTransformation(new ScaleTransformation(width, height));
  }

  /**
   * Cut out the given box; null coordinates centre the crop
   * Laravel: Image::crop()
   */
  crop(width: number, height: number, x?: number | null, y?: number | null): Image {
    return this.withTransformation(new CropTransformation(width, height, x, y));
  }

  /**
   * Resize-and-crop to fill the given box exactly
   * Laravel: Image::cover()
   */
  cover(width: number, height: number, position: CoverPosition = 'center'): Image {
    return this.withTransformation(new CoverTransformation(width, height, position));
  }

  /**
   * Fit inside the box and paint the remainder with `background`
   * Laravel: Image::contain()
   */
  contain(width: number, height: number, background: string = 'transparent'): Image {
    return this.withTransformation(new ContainTransformation(width, height, background));
  }

  /**
   * Apply the source's EXIF orientation
   * Laravel: Image::orientation()
   */
  orient(): Image {
    return this.withTransformation(new OrientTransformation());
  }

  /**
   * Turn the image by any angle, padding the canvas with `background`
   * Laravel: Image::rotate()
   */
  rotate(degrees: number, background: string = 'transparent'): Image {
    return this.withTransformation(new RotateTransformation(degrees, background));
  }

  /**
   * Mirror across the vertical axis
   * Laravel: Image::flipHorizontally()
   */
  flipHorizontally(): Image {
    return this.withTransformation(new FlipHorizontallyTransformation());
  }

  /**
   * Mirror across the horizontal axis
   * Laravel: Image::flipVertically()
   */
  flipVertically(): Image {
    return this.withTransformation(new FlipVerticallyTransformation());
  }

  /**
   * Desaturate the image
   * Laravel: Image::greyscale()
   */
  grayscale(): Image {
    return this.withTransformation(new GrayscaleTransformation());
  }

  /**
   * Soften the image by the given amount
   * Laravel: Image::blur()
   */
  blur(amount: number = 5): Image {
    return this.withTransformation(new BlurTransformation(amount));
  }

  /**
   * Crisp the image by the given amount
   * Laravel: Image::sharpen()
   */
  sharpen(amount: number = 1): Image {
    return this.withTransformation(new SharpenTransformation(amount));
  }

  /**
   * Apply a registered transformation by name - the extension seam for
   * transformations an application registers via `registerTransformation`
   */
  apply(name: string, args: Record<string, any> = {}): Image {
    return this.withTransformation(createTransformation(name, args));
  }

  // ==================== Output options ====================

  /**
   * Set the target output format
   * Laravel: Image::format()
   */
  format(format: ImageFormatName): Image {
    return this.clone({ output: this.output.withFormat(format) });
  }

  /**
   * Set the encoding quality (1-100)
   */
  quality(quality: number): Image {
    return this.clone({ output: this.output.withQuality(quality) });
  }

  /**
   * Keep embedded metadata in the encoded output
   */
  preserveMetadata(): Image {
    return this.clone({ output: this.output.withMetadata('preserve') });
  }

  /**
   * Drop embedded metadata (the default)
   */
  stripMetadata(): Image {
    return this.clone({ output: this.output.withMetadata('strip') });
  }

  /**
   * Replace any subset of the output contract
   */
  withOutput(options: ImageOutputOptionsInput): Image {
    return this.clone({ output: this.output.merge(options) });
  }

  // ==================== Accessors ====================

  /**
   * Width the encoded output will have, projected through the recorded plan
   */
  width(): number {
    return this.projectedSize().width;
  }

  /**
   * Height the encoded output will have, projected through the recorded plan
   */
  height(): number {
    return this.projectedSize().height;
  }

  /**
   * Format detected from the source bytes (never the filename)
   */
  sourceFormat(): ImageInputFormat {
    if (this.inputFormat === null) {
      throw new InvalidImageSourceException(
        'The stream source has not been inspected yet; await image.loaded() before reading its format.'
      );
    }

    return this.inputFormat;
  }

  /**
   * Media type the encoded output will carry
   */
  mime(): string {
    return this.output.toMime(this.sourceFormat());
  }

  /**
   * Path this image was read from, if any
   */
  path(): string | null {
    return this.sourcePath;
  }

  /**
   * The recorded transformations, in declaration order
   */
  plan(): readonly ImageTransformation[] {
    return this.transformationsList;
  }

  /**
   * Resolve a stream-backed handle into a buffer-backed one; already-ready
   * handles return themselves
   */
  async loaded(): Promise<Image> {
    if (this.sourceStream === null) {
      return this;
    }

    this.loading ??= this.consumeStream().then((buffer) => this.clone({ buffer }));

    return this.loading;
  }

  /**
   * Source metadata (format + dimensions) after the memory-budget checks
   */
  async metadata(): Promise<ImageMetadata> {
    const ready = await this.loaded();
    const format = ready.sourceFormat();

    if (ready.sourceSize !== null) {
      return { ...ready.sourceSize, format, mime: IMAGE_MIME_TYPES[format] };
    }

    // AVIF/TIFF keep their size in containers the header sniff cannot parse;
    // the driver probe stays cheap and still enforces the pixel budget
    return ready.pipeline().inspect(ready.requireBuffer());
  }

  // ==================== Output ====================

  /**
   * Encode to a Buffer: `toBuffer('webp', 80)` or `toBuffer({ format, quality, metadata })`
   */
  async toBuffer(format?: ImageFormatName | ImageOutputOptionsInput | null, quality?: number): Promise<Buffer> {
    const ready = await this.loaded();

    return ready.encode(toOverrides(format, quality));
  }

  /**
   * Encode to a base64 data URL
   * Laravel: Image::toBase64DataUri()
   */
  async toDataUrl(format?: ImageFormatName | ImageOutputOptionsInput | null, quality?: number): Promise<string> {
    const ready = await this.loaded();
    const overrides = toOverrides(format, quality);
    const output = ready.output.merge(overrides);
    const buffer = await ready.encode(overrides);

    return `data:${output.toMime(ready.sourceFormat())};base64,${buffer.toString('base64')}`;
  }

  /**
   * Alias of toDataUrl keeping Laravel's name
   */
  async toBase64DataUri(quality?: number): Promise<string> {
    return this.toDataUrl(quality === undefined ? null : { quality });
  }

  /**
   * Encode and write the image to disk; defaults to the source path like
   * Laravel's save() with no argument
   * Laravel: Image::save()
   */
  async save(path?: string, options?: ImageOutputOptionsInput | number): Promise<string> {
    const target = path ?? this.sourcePath;

    if (target === null || target === undefined) {
      throw new InvalidImageSourceException('save() needs a path; this image was not read from a file.');
    }

    const overrides = typeof options === 'number' ? { quality: options } : options;
    const ready = await this.loaded();
    const buffer = await ready.encode(overrides);

    await writeFile(target, buffer);

    return target;
  }

  /**
   * An inline image response carrying the encoded bytes once
   * Laravel: Image::response()
   */
  async response(filename?: string, options?: ImageOutputOptionsInput): Promise<ImageResponse> {
    return this.imageResponse(filename, 'inline', options);
  }

  /**
   * An attachment ("download") image response
   * Laravel: response()->download($path) applied to an image
   */
  async download(filename?: string, options?: ImageOutputOptionsInput): Promise<ImageResponse> {
    return this.imageResponse(filename, 'attachment', options);
  }

  /**
   * A streamed response: the callback encodes once and hands the single
   * buffer straight to the transport
   * Laravel: Image::stream()
   */
  stream(filename?: string): StreamedResponse {
    return new StreamedResponse(async (raw) => {
      const { buffer, mime } = await this.encodeWithMime();
      const name = sanitizeFilename(filename ?? this.defaultFilename(mime));

      raw.setHeader('Content-Type', mime);
      raw.setHeader('Content-Disposition', `inline; filename="${name}"`);
      raw.end(buffer);
    });
  }

  // ==================== Internals ====================

  /**
   * Encode through the pipeline with the given overrides applied
   */
  protected async encode(overrides?: ImageOutputOptionsInput): Promise<Buffer> {
    return this.pipeline(overrides).run(this.requireBuffer(), this.transformationsList);
  }

  /**
   * Encode plus the media type the bytes should be served as
   */
  protected async encodeWithMime(overrides?: ImageOutputOptionsInput): Promise<{ buffer: Buffer; mime: string }> {
    const output = this.output.merge(overrides);
    const buffer = await this.encode(overrides);

    return { buffer, mime: output.toMime(this.sourceFormat()) };
  }

  protected async imageResponse(
    filename: string | undefined,
    disposition: 'inline' | 'attachment',
    overrides?: ImageOutputOptionsInput
  ): Promise<ImageResponse> {
    const ready = await this.loaded();
    const { buffer, mime } = await ready.encodeWithMime(overrides);
    const name = sanitizeFilename(filename ?? ready.defaultFilename(mime));

    return new ImageResponse(buffer, {
      'Content-Type': mime,
      'Content-Disposition': `${disposition}; filename="${name}"`,
      'Content-Length': String(buffer.byteLength),
    });
  }

  protected pipeline(overrides?: ImageOutputOptionsInput): ImagePipeline {
    return new ImagePipeline(this.driver, this.output.merge(overrides), this.limits);
  }

  /**
   * Append a validated descriptor, returning the new handle
   */
  protected withTransformation(transformation: ImageTransformation): Image {
    // With the source size already in hand, positional failures happen at
    // declaration time instead of at the first output call
    const size = this.sourceSize === null ? null : this.projectedSize();

    if (size !== null) {
      transformation.validate(size);
    }

    return this.clone({ transformations: [...this.transformationsList, transformation] });
  }

  /**
   * Dimensions of the encoded output, projecting the plan over the source size
   */
  protected projectedSize(): ImageSize {
    if (this.sourceSize === null) {
      throw new InvalidImageSourceException(
        'The source dimensions are not known yet; await image.loaded() (streams) or read from a path/Buffer.'
      );
    }

    let size: ImageSize = this.sourceSize;

    for (const transformation of this.transformationsList) {
      size = transformation.project(size);
    }

    return size;
  }

  protected clone(overrides: Partial<Omit<ImageHandleOptions, 'input'>> & { buffer?: Buffer }): Image {
    const input: ImageInput =
      overrides.buffer ?? (this.buffer !== null ? this.buffer : (this.sourceStream as Readable));

    return new Image({
      driver: overrides.driver ?? this.driver,
      limits: overrides.limits ?? this.limits,
      output: overrides.output ?? this.output,
      input,
      transformations: overrides.transformations ?? this.transformationsList,
    });
  }

  protected requireBuffer(): Buffer {
    if (this.buffer === null) {
      throw new InvalidImageSourceException('The stream source has not been consumed; await image.loaded() first.');
    }

    return this.buffer;
  }

  /**
   * Read a path source under the byte budget, so an oversized file is
   * rejected on its stat before its contents are ever in memory
   */
  protected static readPath(path: string, limits: ImageLimits): Buffer {
    let stats;

    try {
      stats = statSync(path);
    } catch (error) {
      throw new InvalidImageSourceException(`The image file [${path}] could not be read.`, { cause: error });
    }

    if (stats.size > limits.maxInputBytes) {
      throw new ImageSizeExceededException(
        `The image file [${path}] is ${stats.size} bytes, above the configured image.limits.maxInputBytes ` +
          `budget of ${limits.maxInputBytes} bytes.`
      );
    }

    try {
      return readFileSync(path);
    } catch (error) {
      throw new InvalidImageSourceException(`The image file [${path}] could not be read.`, { cause: error });
    }
  }

  /**
   * Consume a readable source under the byte budget; the async iterator
   * destroys the stream when the budget throws mid-read
   */
  protected async consumeStream(): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;

    for await (const chunk of this.sourceStream as Readable) {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

      total += piece.byteLength;

      if (total > this.limits.maxInputBytes) {
        throw new ImageSizeExceededException(
          `The streamed image exceeded the configured image.limits.maxInputBytes budget of ` +
            `${this.limits.maxInputBytes} bytes.`
        );
      }

      chunks.push(piece);
    }

    return Buffer.concat(chunks, total);
  }

  /**
   * image.png / image.jpg style default for response headers
   */
  protected defaultFilename(mime: string): string {
    const extension = mime.split('/')[1] ?? 'bin';
    const stem = this.sourcePath === null ? 'image' : basename(this.sourcePath).replace(/\.[^.]+$/, '');

    return `${stem}.${extension}`;
  }
}
