/**
 * SharpDriver - the bundled Node-native image backend
 *
 * sharp is an optional peer dependency, so the module name is kept in a
 * variable and resolved lazily the first time a driver actually has to work:
 * an application that never encodes an image never pays for the import, and an
 * application that does gets one clear ImageDriverUnavailableException naming
 * `npm install sharp` instead of a module-resolution stack trace. Every
 * Laravel transformation is implemented through the shared descriptor names,
 * which is the whole GD/Imagick-style contract - another backend can be added
 * without touching Image or the pipeline (OCP).
 */

import type { ImageStep } from '../Contracts/ImageDriver';
import type { ImageOutputOptions } from '../ImageOutputOptions';
import type { CropArguments } from '../Support/geometry';
import type { ImageInputFormat, ImageMetadata, ImageOutputFormat } from '../Types';
import { ImageDriverUnavailableException } from '../Exceptions/ImageDriverUnavailableException';
import { ImageSizeExceededException } from '../Exceptions/ImageSizeExceededException';
import { InvalidImageSourceException } from '../Exceptions/InvalidImageSourceException';
import { normalizeOutputFormat } from '../ImageOutputOptions';
import { IMAGE_LIMIT_DEFAULTS } from '../ImagePipeline';
import { resolveCropOffsets } from '../Support/geometry';
import { IMAGE_INPUT_FORMATS, IMAGE_MIME_TYPES, IMAGE_OUTPUT_FORMATS } from '../Types';

/** The name lives in a variable so bundlers keep sharp optional */
const SHARP_MODULE_NAME = 'sharp';

/**
 * sharp's metadata() reports AVIF as "heif" and sometimes JPEG as "jpg";
 * those fold onto the component's format vocabulary
 */
const SHARP_FORMAT_ALIASES: Record<string, string> = {
  heif: 'avif',
  jpg: 'jpeg',
};

export type SharpModule = (input: Buffer, options?: Record<string, any>) => any;
export type SharpModuleLoader = () => Promise<SharpModule>;

export interface SharpDriverConfig {
  /** Hard decode ceiling handed to sharp; defaults to the pipeline pixel budget */
  limitInputPixels?: number;
}

/**
 * Lazily import the optional sharp peer dependency
 */
export const loadSharpModule: SharpModuleLoader = async () => {
  try {
    const mod: any = await import(SHARP_MODULE_NAME);
    const sharp = mod?.default?.default ?? mod?.default ?? mod;

    if (typeof sharp !== 'function') {
      throw new Error('the resolved module does not export a callable sharp factory');
    }

    return sharp as SharpModule;
  } catch (error) {
    if (error instanceof ImageDriverUnavailableException) {
      throw error;
    }

    throw new ImageDriverUnavailableException(SHARP_MODULE_NAME, 'sharp', error);
  }
};

type SharpOperation = (chain: any, step: ImageStep) => any;

/**
 * Transformation name -> chain builder. Each entry maps one registry
 * descriptor onto sharp's pipeline; the chain is returned so operations
 * compose in declaration order.
 */
const operations: Record<string, SharpOperation> = {
  resize: (chain, step) =>
    step.args.width !== null && step.args.height !== null
      ? chain.resize({ width: step.args.width, height: step.args.height, fit: 'fill' })
      : // one-sided resize keeps the aspect ratio, like Laravel
        chain.resize({ width: step.args.width ?? undefined, height: step.args.height ?? undefined, fit: 'inside' }),
  scale: (chain, step) => chain.resize({ width: step.args.width, height: step.args.height, fit: 'inside' }),
  crop: (chain, step) => {
    const { left, top } = resolveCropOffsets(step.args as CropArguments, step.size);

    return chain.extract({ left, top, width: step.args.width, height: step.args.height });
  },
  cover: (chain, step) =>
    chain.resize({
      width: step.args.width,
      height: step.args.height,
      fit: 'cover',
      position: step.args.position,
    }),
  contain: (chain, step) =>
    chain.resize({
      width: step.args.width,
      height: step.args.height,
      fit: 'contain',
      background: step.args.background,
    }),
  // sharp's no-argument rotate() applies the EXIF orientation
  orient: (chain) => chain.rotate(),
  rotate: (chain, step) => chain.rotate(step.args.degrees, { background: step.args.background }),
  flipHorizontally: (chain) => chain.flop(),
  flipVertically: (chain) => chain.flip(),
  grayscale: (chain) => chain.grayscale(),
  blur: (chain, step) => (step.args.amount > 0 ? chain.blur({ sigma: step.args.amount }) : chain),
  sharpen: (chain, step) => (step.args.amount > 0 ? chain.sharpen({ sigma: step.args.amount }) : chain),
};

export class SharpDriver {
  public readonly name = 'sharp';
  public readonly supportedInputFormats: readonly ImageInputFormat[] = IMAGE_INPUT_FORMATS;
  public readonly supportedOutputFormats: readonly ImageOutputFormat[] = IMAGE_OUTPUT_FORMATS;

  protected readonly config: SharpDriverConfig;

  /** Injected by tests to exercise the missing-dependency path deterministically */
  protected readonly loader: SharpModuleLoader;

  protected loading: Promise<SharpModule> | null = null;

  constructor(config: SharpDriverConfig = {}, loader: SharpModuleLoader = loadSharpModule) {
    this.config = config;
    this.loader = loader;
  }

  supports(transformation: string): boolean {
    return Object.prototype.hasOwnProperty.call(operations, transformation);
  }

  /**
   * Header-only metadata read; the pixel budget itself is enforced by the
   * pipeline, so sharp's own limit is lifted here (limitInputPixels: false
   * keeps this a cheap container parse, never a frame allocation)
   */
  async probe(input: Buffer): Promise<ImageMetadata> {
    const sharp = await this.load();

    let metadata: { width?: number; height?: number; format?: string };

    try {
      metadata = await sharp(input, { limitInputPixels: false }).metadata();
    } catch (error) {
      throw this.wrapDriverError(error);
    }

    const rawFormat = metadata.format === undefined ? null : (SHARP_FORMAT_ALIASES[metadata.format] ?? metadata.format);
    const format =
      rawFormat !== null && (IMAGE_INPUT_FORMATS as readonly string[]).includes(rawFormat)
        ? (rawFormat as ImageInputFormat)
        : null;

    if (format === null || !metadata.width || !metadata.height) {
      throw new InvalidImageSourceException(
        `The sharp driver cannot read this source${metadata.format ? ` as "${metadata.format}"` : ''}. Supported formats: ${IMAGE_INPUT_FORMATS.join(', ')}.`
      );
    }

    return {
      width: metadata.width,
      height: metadata.height,
      format,
      mime: IMAGE_MIME_TYPES[format],
    };
  }

  /**
   * Apply the ordered steps and encode to the output contract
   */
  async process(
    input: Buffer,
    steps: readonly ImageStep[],
    output: ImageOutputOptions,
    metadata: ImageMetadata
  ): Promise<Buffer> {
    const sharp = await this.load();
    const limitInputPixels = this.config.limitInputPixels ?? IMAGE_LIMIT_DEFAULTS.maxPixels;

    try {
      let chain = sharp(input, { limitInputPixels, animated: false });

      for (const step of steps) {
        chain = operations[step.name](chain, step);
      }

      // sharp strips metadata unless asked to keep it, matching the explicit
      // preserve/strip contract on ImageOutputOptions
      if (output.metadata === 'preserve') {
        chain = chain.withMetadata();
      }

      const format = output.format ?? metadata.format;

      chain = chain.toFormat(normalizeOutputFormat(format, 'output format'), { quality: output.quality });

      return (await chain.toBuffer()) as Buffer;
    } catch (error) {
      if (error instanceof ImageSizeExceededException || error instanceof InvalidImageSourceException) {
        throw error;
      }

      throw this.wrapDriverError(error);
    }
  }

  /**
   * Resolve (and cache) the optional sharp module; anything the loader cannot
   * produce surfaces as the one clear ImageDriverUnavailableException rather
   * than a raw module-resolution error
   */
  protected async load(): Promise<SharpModule> {
    if (this.loading === null) {
      this.loading = this.loader().catch((error) => {
        // A later attempt may succeed once the package is installed
        this.loading = null;

        if (error instanceof ImageDriverUnavailableException) {
          throw error;
        }

        throw new ImageDriverUnavailableException(SHARP_MODULE_NAME, this.name, error);
      });
    }

    return this.loading;
  }

  /**
   * Turn sharp's raw errors into the component's exceptions: oversized decode
   * gets its own type, undecodable bytes read as an invalid source
   */
  protected wrapDriverError(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);

    if (/pixel limit|too many pixels|exceeds pixel/i.test(message)) {
      return new ImageSizeExceededException(`The image exceeds the decoder's pixel budget. ${message}`, {
        cause: error,
      });
    }

    if (/unsupported image|corrupt|truncated|bad image|invalid image|not a/i.test(message)) {
      return new InvalidImageSourceException(`The image could not be decoded: ${message}`, { cause: error });
    }

    return new InvalidImageSourceException(`The sharp image driver failed to process the image: ${message}`, {
      cause: error,
    });
  }
}
