/**
 * Transformation registry - the seam between "what an edit is" (descriptor)
 * and who applies it (driver)
 *
 * Built-ins are registered at module load; applications can
 * `registerTransformation('vignette', ...)` and reach it through
 * `image.apply('vignette', args)` or `createTransformation` without this
 * module or the pipeline changing (OCP).
 */

import type { ImageTransformation } from './ImageTransformation';
import { InvalidTransformationException } from '../Exceptions/InvalidTransformationException';
import { BlurTransformation } from './Blur';
import { SharpenTransformation } from './Blur';
import { ContainTransformation } from './Contain';
import { CoverTransformation } from './Cover';
import { CropTransformation } from './Crop';
import { FlipHorizontallyTransformation, FlipVerticallyTransformation } from './Flip';
import { GrayscaleTransformation } from './Grayscale';
import { OrientTransformation } from './Orient';
import { ResizeTransformation } from './Resize';
import { RotateTransformation } from './Rotate';
import { ScaleTransformation } from './Scale';

export type TransformationFactory = (args?: Record<string, any>) => ImageTransformation;

const registry = new Map<string, TransformationFactory>();

/**
 * Register (or replace) the factory behind a transformation name
 */
export function registerTransformation(name: string, factory: TransformationFactory): void {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new InvalidTransformationException('A transformation name must be a non-empty string.');
  }

  registry.set(name, factory);
}

/**
 * Build a descriptor from a registered name and raw arguments
 */
export function createTransformation(name: string, args: Record<string, any> = {}): ImageTransformation {
  const factory = registry.get(name);

  if (!factory) {
    throw new InvalidTransformationException(
      `Transformation [${name}] is not registered. Registered transformations: ${Array.from(registry.keys()).join(', ')}.`
    );
  }

  return factory(args);
}

/**
 * Names currently in the registry, in registration order
 */
export function registeredTransformations(): string[] {
  return Array.from(registry.keys());
}

registerTransformation(ResizeTransformation.NAME, (args = {}) => new ResizeTransformation(args.width, args.height));
registerTransformation(ScaleTransformation.NAME, (args = {}) => new ScaleTransformation(args.width, args.height));
registerTransformation(
  CropTransformation.NAME,
  (args = {}) => new CropTransformation(args.width, args.height, args.x, args.y)
);
registerTransformation(
  CoverTransformation.NAME,
  (args = {}) => new CoverTransformation(args.width, args.height, args.position)
);
registerTransformation(
  ContainTransformation.NAME,
  (args = {}) => new ContainTransformation(args.width, args.height, args.background)
);
registerTransformation(OrientTransformation.NAME, () => new OrientTransformation());
registerTransformation(
  RotateTransformation.NAME,
  (args = {}) => new RotateTransformation(args.degrees, args.background)
);
registerTransformation(FlipHorizontallyTransformation.NAME, () => new FlipHorizontallyTransformation());
registerTransformation(FlipVerticallyTransformation.NAME, () => new FlipVerticallyTransformation());
registerTransformation(GrayscaleTransformation.NAME, () => new GrayscaleTransformation());
registerTransformation(BlurTransformation.NAME, (args = {}) => new BlurTransformation(args.amount));
registerTransformation(SharpenTransformation.NAME, (args = {}) => new SharpenTransformation(args.amount));

export type { ImageTransformation };
export { ResizeTransformation } from './Resize';
export { ScaleTransformation } from './Scale';
export { CropTransformation } from './Crop';
export { CoverTransformation } from './Cover';
export { ContainTransformation } from './Contain';
export { OrientTransformation } from './Orient';
export { RotateTransformation } from './Rotate';
export { FlipHorizontallyTransformation, FlipVerticallyTransformation } from './Flip';
export { GrayscaleTransformation } from './Grayscale';
export { BlurTransformation, SharpenTransformation, MAX_BLUR_AMOUNT, MAX_SHARPEN_AMOUNT } from './Blur';
