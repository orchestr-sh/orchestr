/**
 * orient - normalise the image against its EXIF orientation
 *
 * Laravel: Image::orientation()/orient(). The transformation only makes sense
 * as the first step (it can swap width and height), so the projection keeps
 * the reported dimensions - drivers re-probe when the swap matters.
 */

import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';

export class OrientTransformation implements ImageTransformation {
  static readonly NAME = 'orient';

  readonly name = OrientTransformation.NAME;
  readonly args: Readonly<Record<string, never>> = Object.freeze({});

  validate(_size: ImageSize): void {
    // Auto-orientation has no arguments to check
  }

  project(size: ImageSize): ImageSize {
    // The orientation value is only known once the driver reads the EXIF
    // block, so dimensions are assumed to survive the rotation
    return { ...size };
  }
}
