/**
 * ImageManager
 *
 * Resolves image drivers by name and hands out Image handles, mirroring
 * Laravel's Illuminate\Image\ImageManager. The `sharp` driver ships built-in
 * (its package stays an optional peer dependency, resolved only when a driver
 * actually processes an image); `extend()` registers another backend - a GD or
 * Imagick-style port, or an in-memory fake - without touching Image or the
 * pipeline (OCP).
 *
 * @example
 * ```typescript
 * const manager = new ImageManager({ driver: 'sharp', limits: { maxPixels: 40_000_000 } });
 *
 * const image = manager.from('photos/cuba.jpg').resize(320, 240).cover(100, 100);
 * await image.toBuffer('webp', 80);
 * ```
 */

import { getGlobalApp } from '@/Support/helpers';
import type { ImageDriver } from './Contracts/ImageDriver';
import type { SharpDriverConfig } from './Drivers/SharpDriver';
import type { ImageInput } from './Image';
import type { ImageMetadataMode, ImageOutputOptionsInput } from './ImageOutputOptions';
import type { ImageLimits } from './ImagePipeline';
import { SharpDriver } from './Drivers/SharpDriver';
import { DriverNotFoundException } from './Exceptions/DriverNotFoundException';
import { Image } from './Image';
import { ImageOutputOptions } from './ImageOutputOptions';

/**
 * Per-driver image configuration, mirroring the `image` config file
 */
export interface ImageConfig {
  /** Default driver name */
  driver: string;
  /** Per-driver sections */
  drivers: {
    sharp: SharpDriverConfig;
    [name: string]: any;
  };
  /** Memory guards applied before any pixel decode */
  limits: ImageLimits;
  /** Output defaults merged under per-handle options */
  output: {
    quality: number;
    metadata: ImageMetadataMode;
  };
}

/**
 * An image driver factory: builds the driver from the full component config
 */
export type ImageDriverFactory = (config: ImageConfig) => ImageDriver;

/**
 * Default configuration merged under whatever the app provides
 */
export const IMAGE_DEFAULTS: ImageConfig = {
  driver: 'sharp',
  drivers: { sharp: {} },
  limits: { maxPixels: 0x3fff * 0x3fff, maxInputBytes: 32 * 1024 * 1024 },
  output: { quality: 80, metadata: 'strip' },
};

export class ImageManager {
  public readonly config: ImageConfig;

  protected drivers: Map<string, ImageDriver> = new Map();

  protected customDrivers: Map<string, ImageDriverFactory> = new Map();

  constructor(config: Partial<ImageConfig> = {}) {
    this.config = {
      driver: config.driver ?? IMAGE_DEFAULTS.driver,
      drivers: { ...IMAGE_DEFAULTS.drivers, ...(config.drivers ?? {}) },
      limits: { ...IMAGE_DEFAULTS.limits, ...(config.limits ?? {}) },
      output: { ...IMAGE_DEFAULTS.output, ...(config.output ?? {}) },
    };
  }

  /**
   * Register a custom image driver
   * Laravel: ImageManager::extend()
   */
  extend(name: string, factory: ImageDriverFactory): this {
    this.customDrivers.set(name, factory);
    this.drivers.delete(name);

    return this;
  }

  /**
   * The default driver name
   * Laravel: ImageManager::getDefaultDriver()
   */
  getDefaultDriver(): string {
    return this.config.driver;
  }

  /**
   * Resolve a driver by name, defaulting to the configured driver
   * Laravel: ImageManager::driver()
   */
  driver(name?: string): ImageDriver {
    const driverName = name ?? this.config.driver;

    const cached = this.drivers.get(driverName);

    if (cached) {
      return cached;
    }

    const driver = this.createDriver(driverName);
    this.drivers.set(driverName, driver);

    return driver;
  }

  /**
   * Start an image handle on the default driver
   * Laravel: ImageManager::read()
   */
  from(input: ImageInput, options?: ImageOutputOptionsInput | ImageOutputOptions): Image {
    return new Image({
      driver: this.driver(),
      limits: this.config.limits,
      output: this.outputFor(options),
      input,
    });
  }

  /**
   * Alias of `from` keeping the Laravel verb on the manager
   */
  read(input: ImageInput, options?: ImageOutputOptionsInput | ImageOutputOptions): Image {
    return this.from(input, options);
  }

  /**
   * Build a driver instance: custom factories first, then the built-in sharp
   * driver
   */
  protected createDriver(name: string): ImageDriver {
    const custom = this.customDrivers.get(name);

    if (custom) {
      return custom(this.config);
    }

    switch (name) {
      case 'sharp':
        return new SharpDriver({
          limitInputPixels: this.config.drivers.sharp?.limitInputPixels ?? this.config.limits.maxPixels,
        });
      default:
        throw new DriverNotFoundException(name, this.availableDrivers());
    }
  }

  protected availableDrivers(): string[] {
    return ['sharp', ...Array.from(this.customDrivers.keys())];
  }

  /**
   * Combine the configured output defaults with per-handle overrides
   */
  protected outputFor(options?: ImageOutputOptionsInput | ImageOutputOptions): ImageOutputOptions {
    if (options instanceof ImageOutputOptions) {
      return options;
    }

    return new ImageOutputOptions({
      quality: this.config.output.quality,
      metadata: this.config.output.metadata,
      ...(options ?? {}),
    });
  }
}

let fallback: ImageManager | null = null;

/**
 * The manager behind the standalone `Image.from()` entry point: the bound
 * 'image' service when an application provides one, otherwise a lazily created
 * manager on the package defaults
 */
export function defaultImageManager(): ImageManager {
  try {
    const app = getGlobalApp();

    if (app && app.bound('image')) {
      return app.make<ImageManager>('image');
    }
  } catch {
    // No application booted (or none bound the image service yet)
  }

  fallback ??= new ImageManager();

  return fallback;
}
