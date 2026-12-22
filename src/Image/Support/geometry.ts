/**
 * Geometry helpers shared by descriptors and the pipeline so crop-centring
 * arithmetic lives in exactly one place: descriptors validate against it, the
 * pipeline pre-figures the resulting size, and drivers resolve offsets from
 * it through the same function.
 */

import type { ImageSize } from '../Types';
import { InvalidTransformationException } from '../Exceptions/InvalidTransformationException';

export interface CropArguments {
  width: number;
  height: number;
  x: number | null;
  y: number | null;
}

export interface CropOffsets {
  left: number;
  top: number;
}

/**
 * Offsets for a crop of the given box inside `size`: explicit coordinates win,
 * null coordinates centre the crop
 */
export function resolveCropOffsets(args: CropArguments, size: ImageSize): CropOffsets {
  return {
    left: args.x ?? Math.floor((size.width - args.width) / 2),
    top: args.y ?? Math.floor((size.height - args.height) / 2),
  };
}

/**
 * Assert a crop box (with its resolved offsets) fits inside the image entering
 * the crop step, naming the concrete numbers that failed
 */
export function assertCropWithin(args: CropArguments, size: ImageSize): void {
  if (args.width > size.width || args.height > size.height) {
    throw new InvalidTransformationException(
      `Crop of ${args.width}x${args.height} exceeds the ${size.width}x${size.height} image it applies to.`
    );
  }

  const { left, top } = resolveCropOffsets(args, size);

  if (left + args.width > size.width || top + args.height > size.height) {
    throw new InvalidTransformationException(
      `Crop at (${left}, ${top}) of ${args.width}x${args.height} reaches beyond the ` +
        `${size.width}x${size.height} image it applies to.`
    );
  }
}

/**
 * Fit `size` inside a bounding box, preserving aspect ratio - the same
 * containment arithmetic drivers run when scaling, expressed on the projection
 * side so the pipeline can validate coordinates without decoding pixels
 */
export function fitInside(size: ImageSize, boxWidth: number, boxHeight: number): ImageSize {
  const ratio = Math.min(boxWidth / size.width, boxHeight / size.height);

  return {
    width: Math.max(1, Math.round(size.width * ratio)),
    height: Math.max(1, Math.round(size.height * ratio)),
  };
}
