/**
 * resize - set the image to the given dimensions
 *
 * Laravel: Image::resize(). With both dimensions the image is stretched to
 * them exactly; with one, the other keeps the original aspect ratio.
 */

import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';
import { InvalidTransformationException } from '../Exceptions/InvalidTransformationException';
import { optionalDimension } from '../Support/validate';

export class ResizeTransformation implements ImageTransformation {
  static readonly NAME = 'resize';

  readonly name = ResizeTransformation.NAME;
  readonly width: number | null;
  readonly height: number | null;
  readonly args: Readonly<{ width: number | null; height: number | null }>;

  constructor(width?: number | null, height?: number | null) {
    if ((width ?? null) === null && (height ?? null) === null) {
      throw new InvalidTransformationException('resize() requires at least one of width or height.');
    }

    this.width = optionalDimension(width, 'resize width');
    this.height = optionalDimension(height, 'resize height');
    this.args = Object.freeze({ width: this.width, height: this.height });
    Object.freeze(this);
  }

  validate(_size: ImageSize): void {
    // Dimensions were validated at construction
  }

  project(size: ImageSize): ImageSize {
    if (this.width !== null && this.height !== null) {
      return { width: this.width, height: this.height };
    }

    if (this.width !== null) {
      return { width: this.width, height: Math.max(1, Math.round((size.height * this.width) / size.width)) };
    }

    const height = this.height as number;

    return { width: Math.max(1, Math.round((size.width * height) / size.height)), height };
  }
}
