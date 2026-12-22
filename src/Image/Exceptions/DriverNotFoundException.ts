import { ImageException } from './ImageException';

/**
 * DriverNotFoundException - an unregistered driver name was requested from
 * the ImageManager; the message lists what is available
 *
 * Laravel: Illuminate\Image\Exceptions\DriverNotFoundException
 */
export class DriverNotFoundException extends ImageException {
  constructor(driverName: string, available: readonly string[]) {
    super(
      `Image driver [${driverName}] is not defined. Available drivers: ${available.length > 0 ? available.join(', ') : 'none'}.`
    );
    this.name = 'DriverNotFoundException';
  }
}
