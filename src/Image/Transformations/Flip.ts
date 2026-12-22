/**
 * flipHorizontally / flipVertically - mirror the image across an axis
 *
 * Laravel: Image::flipHorizontally() / Image::flipVertically(). Mirroring never
 * changes the dimensions, so both share one descriptor shape.
 */

import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';

abstract class FlipTransformation implements ImageTransformation {
  abstract readonly name: string;
  readonly args: Readonly<Record<string, never>> = Object.freeze({});

  validate(_size: ImageSize): void {
    // Mirroring has no arguments to check
  }

  project(size: ImageSize): ImageSize {
    return { ...size };
  }
}

export class FlipHorizontallyTransformation extends FlipTransformation {
  static readonly NAME = 'flipHorizontally';

  readonly name = FlipHorizontallyTransformation.NAME;

  constructor() {
    super();
    Object.freeze(this);
  }
}

export class FlipVerticallyTransformation extends FlipTransformation {
  static readonly NAME = 'flipVertically';

  readonly name = FlipVerticallyTransformation.NAME;

  constructor() {
    super();
    Object.freeze(this);
  }
}
