import type { ImageSize } from '../Types';

/**
 * ImageTransformation - an immutable descriptor of one edit step
 *
 * Descriptors carry no pixel logic: they record *what* should happen (and
 * validate the arguments at declaration time), the pipeline sequences them,
 * and drivers decide *how*. `project` lets the pipeline track dimensions
 * without decoding pixels, which is what keeps crop-coordinate checks and the
 * oversized-image guard possible up front.
 */
export interface ImageTransformation {
  /** Registry name; drivers resolve their operation against this */
  readonly name: string;

  /** Frozen, driver-facing arguments */
  readonly args: Readonly<Record<string, any>>;

  /**
   * Validate the descriptor against the dimensions entering the step
   * (positional rules such as crop coordinates); argument shape was already
   * checked when the descriptor was constructed
   */
  validate(size: ImageSize): void;

  /**
   * Dimensions leaving the step, projected from the dimensions entering it
   */
  project(size: ImageSize): ImageSize;
}
