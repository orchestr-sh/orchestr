/**
 * rotate - turn the image by an arbitrary angle, padding the expanded canvas
 * with a background colour
 *
 * Laravel: Image::rotate(degrees, backgroundColor). Right angles swap the
 * dimensions, which the projection tracks for later crop validation.
 */

import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';
import { normalizeColor, normalizeDegrees } from '../Support/validate';

export class RotateTransformation implements ImageTransformation {
  static readonly NAME = 'rotate';

  readonly name = RotateTransformation.NAME;
  readonly degrees: number;
  readonly background: string;
  readonly args: Readonly<{ degrees: number; background: string }>;

  constructor(degrees: number, background: string = 'transparent') {
    this.degrees = normalizeDegrees(degrees, 'rotate degrees');
    this.background = normalizeColor(background, 'rotate background');
    this.args = Object.freeze({ degrees: this.degrees, background: this.background });
    Object.freeze(this);
  }

  validate(_size: ImageSize): void {
    // Rotation is well defined at any size; padding absorbs the corners
  }

  project(size: ImageSize): ImageSize {
    if (this.degrees === 90 || this.degrees === 270) {
      return { width: size.height, height: size.width };
    }

    // Oblique angles grow the canvas unpredictably; drivers report the truth
    return { ...size };
  }
}
