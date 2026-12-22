import { ImageException } from './ImageException';

/**
 * InvalidImageSourceException - the input is not something the component can
 * read: an unreadable path, empty bytes, or bytes that are not a supported
 * raster image. Detection is from magic bytes, never from the filename alone.
 *
 * Laravel: Illuminate\Image\Exceptions\InvalidImageException
 */
export class InvalidImageSourceException extends ImageException {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InvalidImageSourceException';
  }
}
