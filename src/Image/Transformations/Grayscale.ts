/**
 * grayscale - drop the colour channels
 *
 * Laravel: Image::greyscale(). The spelling follows the ticket's public API
 * while the behaviour matches Laravel's.
 */

import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';

export class GrayscaleTransformation implements ImageTransformation {
  static readonly NAME = 'grayscale';

  readonly name = GrayscaleTransformation.NAME;
  readonly args: Readonly<Record<string, never>> = Object.freeze({});

  validate(_size: ImageSize): void {
    // Desaturation is well defined for every image
  }

  project(size: ImageSize): ImageSize {
    return { ...size };
  }
}
