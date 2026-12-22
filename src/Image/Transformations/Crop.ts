/**
 * crop - cut the given box out of the image
 *
 * Laravel: Image::crop(width, height, x, y). Null coordinates centre the crop.
 * Bounds are validated against the dimensions *entering the step*, so
 * `resize(64, 64).crop(80, 80)` fails at declaration and `crop(80, 80).resize(64, 64)`
 * does not - the pipeline projects each step before checking the next.
 */

import type { CropArguments } from '../Support/geometry';
import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';
import { assertCropWithin, resolveCropOffsets } from '../Support/geometry';
import { optionalCoordinate, requireDimension } from '../Support/validate';

export class CropTransformation implements ImageTransformation, CropArguments {
  static readonly NAME = 'crop';

  readonly name = CropTransformation.NAME;
  readonly width: number;
  readonly height: number;
  readonly x: number | null;
  readonly y: number | null;
  readonly args: Readonly<{ width: number; height: number; x: number | null; y: number | null }>;

  constructor(width: number, height: number, x?: number | null, y?: number | null) {
    this.width = requireDimension(width, 'crop width');
    this.height = requireDimension(height, 'crop height');
    this.x = optionalCoordinate(x, 'crop x');
    this.y = optionalCoordinate(y, 'crop y');
    this.args = Object.freeze({ width: this.width, height: this.height, x: this.x, y: this.y });
    Object.freeze(this);
  }

  validate(size: ImageSize): void {
    assertCropWithin(this, size);
  }

  project(_size: ImageSize): ImageSize {
    return { width: this.width, height: this.height };
  }

  /**
   * Effective top-left of the crop, centring when coordinates were omitted
   */
  offsets(size: ImageSize): ReturnType<typeof resolveCropOffsets> {
    return resolveCropOffsets(this, size);
  }
}
