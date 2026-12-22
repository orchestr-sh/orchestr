import { ImageException } from './ImageException';

/**
 * ImageDriverUnavailableException - a driver depends on an optional peer
 * package the application has not installed. Resolution stays lazy, so the
 * failure surfaces only when the driver is actually used, and the message
 * names the exact install command instead of leaking a module-resolution
 * stack trace.
 *
 * Laravel: the "The required GD PHP extension is missing." RuntimeExceptions
 */
export class ImageDriverUnavailableException extends ImageException {
  constructor(packageName: string, driverName: string = packageName, cause?: unknown) {
    super(
      `The "${driverName}" image driver requires the optional "${packageName}" package, ` +
        `which is not installed. Add it with "npm install ${packageName}".`,
      cause === undefined ? undefined : { cause }
    );
    this.name = 'ImageDriverUnavailableException';
  }
}
