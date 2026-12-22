/**
 * Image component (Illuminate\Image) - driver-based image processing
 *
 * Public surface: the fluent `Image` handle, the `ImageManager` driver
 * resolver, `ImagePipeline` execution and validation, `ImageOutputOptions`
 * encoding contracts, the immutable transformation descriptors and their
 * registry, the `ImageDriver` contract every backend implements, and the
 * component exceptions.
 */

export { Image } from './Image';
export type { ImageInput, ImageHandleOptions } from './Image';
export { ImageManager, IMAGE_DEFAULTS, defaultImageManager } from './ImageManager';
export type { ImageConfig, ImageDriverFactory } from './ImageManager';
export { ImagePipeline, IMAGE_LIMIT_DEFAULTS } from './ImagePipeline';
export type { ImageLimits } from './ImagePipeline';
export { ImageOutputOptions, DEFAULT_OUTPUT_QUALITY, normalizeOutputFormat } from './ImageOutputOptions';
export type { ImageOutputOptionsInput, ImageMetadataMode } from './ImageOutputOptions';
export { ImageResponse } from './ImageResponse';
export { SharpDriver, loadSharpModule } from './Drivers/SharpDriver';
export type { SharpDriverConfig, SharpModule, SharpModuleLoader } from './Drivers/SharpDriver';

export type { ImageDriver, ImageStep } from './Contracts/ImageDriver';

export { IMAGE_INPUT_FORMATS, IMAGE_OUTPUT_FORMATS, IMAGE_MIME_TYPES, isImageOutputFormat } from './Types';
export type { ImageFormatName, ImageInputFormat, ImageMetadata, ImageOutputFormat, ImageSize } from './Types';

export { COVER_POSITIONS } from './Support/validate';
export type { CoverPosition } from './Support/validate';
export { detectInputFormat } from './Support/detectFormat';
export { resolveCropOffsets, fitInside } from './Support/geometry';

export {
  registerTransformation,
  createTransformation,
  registeredTransformations,
  ResizeTransformation,
  ScaleTransformation,
  CropTransformation,
  CoverTransformation,
  ContainTransformation,
  OrientTransformation,
  RotateTransformation,
  FlipHorizontallyTransformation,
  FlipVerticallyTransformation,
  GrayscaleTransformation,
  BlurTransformation,
  SharpenTransformation,
  MAX_BLUR_AMOUNT,
  MAX_SHARPEN_AMOUNT,
} from './Transformations';
export type { ImageTransformation, TransformationFactory } from './Transformations';

export { ImageServiceProvider } from './ImageServiceProvider';

export { ImageException } from './Exceptions/ImageException';
export { InvalidImageSourceException } from './Exceptions/InvalidImageSourceException';
export { ImageSizeExceededException } from './Exceptions/ImageSizeExceededException';
export { InvalidTransformationException } from './Exceptions/InvalidTransformationException';
export { InvalidOutputOptionsException } from './Exceptions/InvalidOutputOptionsException';
export { UnsupportedTransformationException } from './Exceptions/UnsupportedTransformationException';
export { DriverNotFoundException } from './Exceptions/DriverNotFoundException';
export { ImageDriverUnavailableException } from './Exceptions/ImageDriverUnavailableException';
