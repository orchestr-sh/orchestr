/**
 * scale - shrink or grow the image to fit inside a box, aspect ratio intact
 *
 * Laravel: Image::scale(). The image is never cropped and never exceeds the
 * given bounds; the projection mirrors the containment drivers perform.
 */

import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';
import { fitInside } from '../Support/geometry';
import { requireDimension } from '../Support/validate';

export class ScaleTransformation implements ImageTransformation {
  static readonly NAME = 'scale';

  readonly name = ScaleTransformation.NAME;
  readonly width: number;
  readonly height: number;
  readonly args: Readonly<{ width: number; height: number }>;

  constructor(width: number, height: number) {
    this.width = requireDimension(width, 'scale width');
    this.height = requireDimension(height, 'scale height');
    this.args = Object.freeze({ width: this.width, height: this.height });
    Object.freeze(this);
  }

  validate(_size: ImageSize): void {
    // Fitting inside any box is always well defined
  }

  project(size: ImageSize): ImageSize {
    return fitInside(size, this.width, this.height);
  }
}
