/**
 * ImageException - base of every error raised by the image component
 *
 * Laravel: Illuminate\Image\Exceptions\RuntimeException
 */
export class ImageException extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ImageException';

    // Keep instanceof working when the output is down-levelled
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
