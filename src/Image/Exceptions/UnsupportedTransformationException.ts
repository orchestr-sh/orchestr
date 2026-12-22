import { ImageException } from './ImageException';

/**
 * UnsupportedTransformationException - the resolved driver does not implement
 * the named transformation; the pipeline raises this before any pixel work so
 * the caller can switch drivers instead of failing halfway
 */
export class UnsupportedTransformationException extends ImageException {
  constructor(driverName: string, transformationName: string) {
    super(`The "${driverName}" image driver does not support the [${transformationName}] transformation.`);
    this.name = 'UnsupportedTransformationException';
  }
}
