/**
 * contain - fit the image inside the box and paint the remainder with a
 * background so the result is exactly the requested size
 *
 * Laravel: Image::contain(width, height, backgroundColor).
 */

import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';
import { normalizeColor, requireDimension } from '../Support/validate';

export class ContainTransformation implements ImageTransformation {
  static readonly NAME = 'contain';

  readonly name = ContainTransformation.NAME;
  readonly width: number;
  readonly height: number;
  readonly background: string;
  readonly args: Readonly<{ width: number; height: number; background: string }>;

  constructor(width: number, height: number, background: string = 'transparent') {
    this.width = requireDimension(width, 'contain width');
    this.height = requireDimension(height, 'contain height');
    this.background = normalizeColor(background, 'contain background');
    this.args = Object.freeze({ width: this.width, height: this.height, background: this.background });
    Object.freeze(this);
  }

  validate(_size: ImageSize): void {
    // Padding to any box is well defined at any source size
  }

  project(_size: ImageSize): ImageSize {
    return { width: this.width, height: this.height };
  }
}
