/**
 * cover - resize-and-crop to fill the given box exactly
 *
 * Laravel: Image::cover(width, height, position). The box dimensions are the
 * result; position selects which part survives the crop.
 */

import type { CoverPosition } from '../Support/validate';
import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';
import { requireDimension, requirePosition } from '../Support/validate';

export class CoverTransformation implements ImageTransformation {
  static readonly NAME = 'cover';

  readonly name = CoverTransformation.NAME;
  readonly width: number;
  readonly height: number;
  readonly position: CoverPosition;
  readonly args: Readonly<{ width: number; height: number; position: CoverPosition }>;

  constructor(width: number, height: number, position: CoverPosition = 'center') {
    this.width = requireDimension(width, 'cover width');
    this.height = requireDimension(height, 'cover height');
    this.position = requirePosition(position, 'cover position');
    this.args = Object.freeze({ width: this.width, height: this.height, position: this.position });
    Object.freeze(this);
  }

  validate(_size: ImageSize): void {
    // Covering any box is well defined at any source size
  }

  project(_size: ImageSize): ImageSize {
    return { width: this.width, height: this.height };
  }
}
