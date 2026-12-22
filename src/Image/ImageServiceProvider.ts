/**
 * ImageServiceProvider
 *
 * Binds the ImageManager into the container under 'image', assembling its
 * configuration from the `image` config section with Laravel-style defaults.
 * Register it after the ConfigServiceProvider so configured values win:
 *
 * Laravel: Illuminate\Image\ImageServiceProvider
 *
 * @example
 * ```typescript
 * app.instance('config', new Config({ image: { driver: 'sharp' } }));
 * app.register(ImageServiceProvider);
 *
 * Image.from('photo.jpg').grayscale().save('thumb.jpg');
 * ```
 */

import type { Config as ConfigClass } from '@/Foundation/Config/Config';
import type { ImageConfig } from '@/Image/ImageManager';
import { ServiceProvider } from '@/Foundation/ServiceProvider';
import { ImageManager } from '@/Image/ImageManager';

export class ImageServiceProvider extends ServiceProvider {
  register(): void {
    this.app.singleton('image', () => new ImageManager(this.getConfig()));
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['image'];
  }

  /**
   * Pull the raw `image` configuration out of the config repository
   */
  protected getConfig(): Partial<ImageConfig> {
    const configService = this.configService();

    if (!configService) {
      return {};
    }

    const section = configService.get('image');

    return section && typeof section === 'object' ? (section as Partial<ImageConfig>) : {};
  }

  /**
   * Resolve the config repository when the ConfigServiceProvider registered
   * one
   */
  protected configService(): ConfigClass | null {
    try {
      return this.app.bound('config') ? this.app.make<ConfigClass>('config') : null;
    } catch {
      return null;
    }
  }
}
