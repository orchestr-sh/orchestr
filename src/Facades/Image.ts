/**
 * Image Facade
 *
 * Provides static access to the image manager and, through it, image handles
 * on the default driver.
 *
 * @example
 * ```typescript
 * import { Image } from '@orchestr-sh/orchestr/Facades';
 *
 * const thumb = await Image.from('photos/cuba.jpg').resize(320, 240).cover(100, 100);
 * await thumb.save('photos/cuba-thumb.webp');
 *
 * Image.driver('imagick'); // switch drivers per call once another backend registers
 * ```
 */

import type { ImageManager } from '@/Image/ImageManager';
import { Facade } from '@/Support/Facade';

class ImageFacadeClass extends Facade {
  protected static getFacadeAccessor(): string {
    return 'image';
  }
}

export const Image = new Proxy(ImageFacadeClass, {
  get(target, prop) {
    // First check if it's a static method on the facade class itself
    if (prop in target) {
      const value = (target as any)[prop];
      if (typeof value === 'function') {
        return value.bind(target);
      }
      return value;
    }

    // Then proxy to the manager, which hands out Image handles from `from`
    // and forwards driver resolution/registration
    try {
      const root = (target as any).getFacadeRoot() as ImageManager;
      if (root && prop in root) {
        const value = (root as any)[prop];
        if (typeof value === 'function') {
          return (...args: any[]) => value.apply(root, args);
        }
        return value;
      }
    } catch (error) {
      // Facade root not available yet
    }

    return undefined;
  },
}) as unknown as typeof ImageFacadeClass & ImageManager;
