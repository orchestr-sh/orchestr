/**
 * Input format detection - the component sniffs magic bytes before trusting
 * anything else, so a text file renamed `.png` and a mislabelled JPEG both
 * fail (or report their real format) instead of reaching a decoder blind.
 */

import { sniffMagicBytes } from '@/Support/Mimes';
import type { ImageInputFormat } from '../Types';
import { InvalidImageSourceException } from '../Exceptions/InvalidImageSourceException';
import { IMAGE_INPUT_FORMATS, IMAGE_MIME_TYPES } from '../Types';

const MIME_TO_FORMAT: Record<string, ImageInputFormat> = Object.fromEntries(
  Object.entries(IMAGE_MIME_TYPES).map(([format, mime]) => [mime, format as ImageInputFormat])
);

/**
 * Format of the image bytes from their signatures, or null when the buffer is
 * not one of the raster formats this component reads
 */
export function detectInputFormat(input: Buffer): ImageInputFormat {
  if (!Buffer.isBuffer(input) || input.byteLength === 0) {
    throw new InvalidImageSourceException('The image source is empty; expected image bytes.');
  }

  const mime = sniffMagicBytes(input);

  if (mime !== null) {
    const format = MIME_TO_FORMAT[mime];

    if (format !== undefined) {
      return format;
    }

    throw new InvalidImageSourceException(
      `The source bytes are "${mime}", not a supported image (${IMAGE_INPUT_FORMATS.join(', ')}).`
    );
  }

  // sniffMagicBytes predates AVIF/TIFF signatures; both are read here so the
  // container brand - not the filename - decides
  if (isAvif(input)) {
    return 'avif';
  }

  if (isTiff(input)) {
    return 'tiff';
  }

  throw new InvalidImageSourceException(
    `The source bytes do not match a supported image (${IMAGE_INPUT_FORMATS.join(', ')}). Filenames are not trusted; the content is inspected.`
  );
}

/**
 * ISO-BMFF container carrying an AVIF/AVIS brand
 */
function isAvif(input: Buffer): boolean {
  if (input.byteLength < 12 || input.toString('latin1', 4, 8) !== 'ftyp') {
    return false;
  }

  const brand = input.toString('latin1', 8, 12);

  return brand === 'avif' || brand === 'avis';
}

/**
 * Little- or big-endian TIFF header ("II*\0" / "MM\0*")
 */
function isTiff(input: Buffer): boolean {
  if (input.byteLength < 4) {
    return false;
  }

  const head = input.toString('latin1', 0, 4);

  return head === 'II*\u0000' || head === 'MM\u0000*';
}
