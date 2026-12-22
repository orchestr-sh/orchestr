import { ImageException } from './ImageException';

/**
 * InvalidTransformationException - a transformation descriptor was built with
 * unusable arguments (bad dimensions, crop coordinates, rotation angle or
 * blur/sharpen amounts), or was requested by a name that is not registered
 *
 * Laravel: the InvalidArgumentException paths inside Illuminate\Image
 */
export class InvalidTransformationException extends ImageException {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InvalidTransformationException';
  }
}
