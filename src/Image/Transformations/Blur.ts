/**
 * blur / sharpen - soften or crisp the image by a bounded amount
 *
 * Laravel: Image::blur(amount) / Image::sharpen(amount). The amount is an
 * integer intensity; drivers map it onto their own kernel/sigma scale, so the
 * descriptor only records the validated range.
 */

import type { ImageSize } from '../Types';
import type { ImageTransformation } from './ImageTransformation';
import { requireBoundedInteger } from '../Support/validate';

/** Largest blur intensity the component accepts */
export const MAX_BLUR_AMOUNT = 100;

/** Largest sharpen intensity the component accepts */
export const MAX_SHARPEN_AMOUNT = 10;

abstract class AmountTransformation implements ImageTransformation {
  abstract readonly name: string;
  readonly amount: number;
  readonly args: Readonly<{ amount: number }>;

  protected constructor(amount: number, label: string, max: number) {
    this.amount = requireBoundedInteger(amount, label, 0, max);
    this.args = Object.freeze({ amount: this.amount });
  }

  validate(_size: ImageSize): void {
    // The amount was bounded at construction
  }

  project(size: ImageSize): ImageSize {
    return { ...size };
  }
}

export class BlurTransformation extends AmountTransformation {
  static readonly NAME = 'blur';

  readonly name = BlurTransformation.NAME;

  constructor(amount: number = 5) {
    super(amount, 'blur amount', MAX_BLUR_AMOUNT);
    Object.freeze(this);
  }
}

export class SharpenTransformation extends AmountTransformation {
  static readonly NAME = 'sharpen';

  readonly name = SharpenTransformation.NAME;

  constructor(amount: number = 1) {
    super(amount, 'sharpen amount', MAX_SHARPEN_AMOUNT);
    Object.freeze(this);
  }
}
