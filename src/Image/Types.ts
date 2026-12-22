/**
 * Image component types - the format vocabulary, pixel sizes and probed
 * metadata shared by Image handles, the pipeline and every driver.
 *
 * Mirrors the shape of Laravel 13's Illuminate\Image.
 */

/** Raster formats the image component can read */
export type ImageInputFormat = 'jpeg' | 'png' | 'gif' | 'webp' | 'bmp' | 'avif' | 'tiff';

/** Formats the image component can write */
export type ImageOutputFormat = 'jpeg' | 'png' | 'gif' | 'webp' | 'avif' | 'tiff';

/** Format names accepted wherever an explicit output format is requested */
export type ImageFormatName = ImageOutputFormat | 'jpg';

/**
 * Pixel dimensions of an image
 */
export interface ImageSize {
  width: number;
  height: number;
}

/**
 * Source information read from a decoded image's header
 */
export interface ImageMetadata extends ImageSize {
  /** Input format detected from the source bytes (never from the filename) */
  format: ImageInputFormat;
  /** Media type for the detected format */
  mime: string;
}

export const IMAGE_INPUT_FORMATS: readonly ImageInputFormat[] = ['jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'tiff'];

export const IMAGE_OUTPUT_FORMATS: readonly ImageOutputFormat[] = ['jpeg', 'png', 'gif', 'webp', 'avif', 'tiff'];

/**
 * Media type for each readable format; output formats are a subset
 */
export const IMAGE_MIME_TYPES: Record<ImageInputFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  tiff: 'image/tiff',
};

/**
 * Canonical format name: 'jpg' and every IMAGE_OUTPUT_FORMATS member pass,
 * anything else fails
 */
export function isImageOutputFormat(value: unknown): value is ImageFormatName {
  return value === 'jpg' || IMAGE_OUTPUT_FORMATS.includes(value as ImageOutputFormat);
}
