import { ImageException } from './ImageException';

/**
 * ImageSizeExceededException - the source is too large to process within the
 * configured memory budget (image.limits.maxInputBytes / maxPixels). The
 * check runs on header-level metadata before any pixels are decoded, so an
 * oversized image fails without ever allocating its frame buffer.
 */
export class ImageSizeExceededException extends ImageException {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ImageSizeExceededException';
  }
}
