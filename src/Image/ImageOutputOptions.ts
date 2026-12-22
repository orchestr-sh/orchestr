/**
 * ImageOutputOptions - the explicit encoding contract for one output
 *
 * Laravel: Illuminate\Image\ImageOutputOptions. Format, quality and metadata
 * handling are always named here rather than implied by a filename, and every
 * mutator returns a new frozen instance so a shared options object can never
 * drift under a pipeline that already captured it.
 */

import type { ImageFormatName, ImageInputFormat, ImageOutputFormat } from './Types';
import { InvalidOutputOptionsException } from './Exceptions/InvalidOutputOptionsException';
import { IMAGE_MIME_TYPES, IMAGE_OUTPUT_FORMATS, isImageOutputFormat } from './Types';

/** Whether the encoded image keeps or drops embedded metadata */
export type ImageMetadataMode = 'preserve' | 'strip';

export interface ImageOutputOptionsInput {
  /** Target format, or null to keep the input format (Laravel's default) */
  format?: ImageFormatName | null;
  /** Encoding quality, 1-100 */
  quality?: number;
  /** Metadata handling; defaults to stripping */
  metadata?: ImageMetadataMode;
}

/** Default quality applied to encoded output */
export const DEFAULT_OUTPUT_QUALITY = 80;

const METADATA_MODES: readonly ImageMetadataMode[] = ['preserve', 'strip'];

/**
 * Canonical output format: 'jpg' folds onto 'jpeg'; anything unsupported throws
 */
export function normalizeOutputFormat(value: unknown, label = 'format'): ImageOutputFormat {
  if (typeof value === 'string' && isImageOutputFormat(value)) {
    return value === 'jpg' ? 'jpeg' : (value as ImageOutputFormat);
  }

  throw new InvalidOutputOptionsException(
    `${label} "${String(value)}" is not a supported image format. Available formats: ${IMAGE_OUTPUT_FORMATS.join(', ')}.`
  );
}

export class ImageOutputOptions {
  readonly format: ImageOutputFormat | null;
  readonly quality: number;
  readonly metadata: ImageMetadataMode;

  constructor(input: ImageOutputOptionsInput = {}) {
    const format = input.format ?? null;

    this.format = format === null ? null : normalizeOutputFormat(format);
    this.quality = ImageOutputOptions.validateQuality(input.quality ?? DEFAULT_OUTPUT_QUALITY);
    this.metadata = ImageOutputOptions.validateMetadata(input.metadata ?? 'strip');

    Object.freeze(this);
  }

  /**
   * Accept an options instance or a plain bag, always returning an instance
   */
  static from(options?: ImageOutputOptions | ImageOutputOptionsInput | null): ImageOutputOptions {
    if (options instanceof ImageOutputOptions) {
      return options;
    }

    return new ImageOutputOptions(options ?? {});
  }

  /**
   * Merge overrides onto these options into a new instance
   */
  merge(overrides?: ImageOutputOptionsInput | null): ImageOutputOptions {
    if (!overrides) {
      return this;
    }

    return new ImageOutputOptions({
      // an explicit null means "keep the input format", so only undefined
      // falls back to the current value
      format: overrides.format === undefined ? this.format : overrides.format,
      quality: overrides.quality ?? this.quality,
      metadata: overrides.metadata ?? this.metadata,
    });
  }

  withFormat(format: ImageFormatName | null): ImageOutputOptions {
    return this.merge({ format });
  }

  withQuality(quality: number): ImageOutputOptions {
    return this.merge({ quality });
  }

  withMetadata(metadata: ImageMetadataMode): ImageOutputOptions {
    return this.merge({ metadata });
  }

  /**
   * Media type of the encoded output for a given input format
   */
  toMime(inputFormat: ImageInputFormat): string {
    return IMAGE_MIME_TYPES[this.format ?? inputFormat];
  }

  private static validateQuality(quality: unknown): number {
    if (typeof quality !== 'number' || !Number.isInteger(quality) || quality < 1 || quality > 100) {
      throw new InvalidOutputOptionsException(
        `Image quality must be an integer between 1 and 100, received ${String(quality)}.`
      );
    }

    return quality;
  }

  private static validateMetadata(metadata: unknown): ImageMetadataMode {
    if (!METADATA_MODES.includes(metadata as ImageMetadataMode)) {
      throw new InvalidOutputOptionsException(
        `Image metadata handling must be one of ${METADATA_MODES.join(', ')}, received ${String(metadata)}.`
      );
    }

    return metadata as ImageMetadataMode;
  }
}
