import type { ImageOutputOptions } from '../ImageOutputOptions';
import type { ImageMetadata, ImageInputFormat, ImageOutputFormat, ImageSize } from '../Types';

/**
 * One validated step handed to a driver: the transformation name, its frozen
 * arguments, and the image dimensions entering the step. Drivers resolve crop
 * centring and other positional work from `size`, so the geometry is computed
 * once by the pipeline instead of re-probed per backend.
 */
export interface ImageStep {
  readonly name: string;
  readonly args: Readonly<Record<string, any>>;
  readonly size: ImageSize;
}

/**
 * ImageDriver - the contract every backend (the bundled `sharp` driver, a GD
 * or Imagick port, an in-memory fake) satisfies
 *
 * Laravel: Illuminate\Contracts\Image\ImageHandler + the driver classes under
 * Illuminate\Image\Drivers. The pipeline never reaches past this interface, so
 * adding a backend means implementing it, not editing Image/ImagePipeline
 * (OCP).
 */
export interface ImageDriver {
  /** Driver name as used in config and error messages */
  readonly name: string;

  /** Raster formats this backend can decode */
  readonly supportedInputFormats: readonly ImageInputFormat[];

  /** Formats this backend can encode */
  readonly supportedOutputFormats: readonly ImageOutputFormat[];

  /**
   * Read source dimensions and format from header data only; the pipeline runs
   * this before accepting the image against its pixel budget
   */
  probe(input: Buffer): Promise<ImageMetadata>;

  /** Whether this backend implements the named transformation */
  supports(transformation: string): boolean;

  /**
   * Apply the steps in the given order and encode to the output contract
   */
  process(
    input: Buffer,
    steps: readonly ImageStep[],
    output: ImageOutputOptions,
    metadata: ImageMetadata
  ): Promise<Buffer>;
}
