/**
 * Transformation descriptors, their registry, and output options
 *
 * These run without sharp: descriptors are immutable value objects and never
 * touch a driver, exactly as the ticket requires.
 */

import { describe, it, expect } from 'vitest';
import type { ImageTransformation } from '@/Image/Transformations';
import { InvalidOutputOptionsException } from '@/Image/Exceptions/InvalidOutputOptionsException';
import { InvalidTransformationException } from '@/Image/Exceptions/InvalidTransformationException';
import { DEFAULT_OUTPUT_QUALITY, ImageOutputOptions, normalizeOutputFormat } from '@/Image/ImageOutputOptions';
import { fitInside, resolveCropOffsets } from '@/Image/Support/geometry';
import { COVER_POSITIONS } from '@/Image/Support/validate';
import {
  createTransformation,
  registerTransformation,
  registeredTransformations,
  BlurTransformation,
  ContainTransformation,
  CoverTransformation,
  CropTransformation,
  FlipHorizontallyTransformation,
  FlipVerticallyTransformation,
  GrayscaleTransformation,
  MAX_BLUR_AMOUNT,
  MAX_SHARPEN_AMOUNT,
  OrientTransformation,
  ResizeTransformation,
  RotateTransformation,
  ScaleTransformation,
  SharpenTransformation,
} from '@/Image/Transformations';

const SIZE = { width: 800, height: 600 };

describe('transformation registry', () => {
  it('ships all twelve Laravel-matching transformations', () => {
    expect(registeredTransformations()).toEqual(
      expect.arrayContaining([
        'resize',
        'scale',
        'crop',
        'cover',
        'contain',
        'orient',
        'rotate',
        'flipHorizontally',
        'flipVertically',
        'grayscale',
        'blur',
        'sharpen',
      ])
    );
  });

  it('builds descriptors from raw arguments by name', () => {
    const blur = createTransformation('blur', { amount: 8 });

    expect(blur).toBeInstanceOf(BlurTransformation);
    expect(blur.args).toEqual({ amount: 8 });

    const crop = createTransformation('crop', { width: 10, height: 20, x: 5, y: 6 });

    expect(crop).toBeInstanceOf(CropTransformation);
    expect(crop.args).toEqual({ width: 10, height: 20, x: 5, y: 6 });
  });

  it('rejects unknown names with the registered set in the message', () => {
    expect(() => createTransformation('vignette')).toThrow(InvalidTransformationException);
    expect(() => createTransformation('vignette')).toThrow(/Registered transformations: .*resize/);
  });

  it('accepts new transformations without touching the pipeline (OCP)', () => {
    class Sepia implements ImageTransformation {
      readonly name = 'sepia';
      readonly args: Readonly<Record<string, any>>;

      constructor(amount: number) {
        if (typeof amount !== 'number' || amount < 0 || amount > 1) {
          throw new InvalidTransformationException('sepia amount must be between 0 and 1.');
        }
        this.args = Object.freeze({ amount });
      }

      validate(_size: { width: number; height: number }): void {}
      project(size: { width: number; height: number }) {
        return { ...size };
      }
    }

    registerTransformation('sepia', (args = {}) => new Sepia(args.amount ?? 0.5));

    const sepia = createTransformation('sepia', { amount: 0.75 });

    expect(sepia.name).toBe('sepia');
    expect(sepia.args).toEqual({ amount: 0.75 });
    expect(() => createTransformation('sepia', { amount: 2 })).toThrow(/between 0 and 1/);
  });

  it('rejects registration under blank names', () => {
    expect(() => registerTransformation('  ', () => new GrayscaleTransformation())).toThrow(/non-empty string/);
  });
});

describe('ResizeTransformation', () => {
  it('stores exact dimensions and stretches both ways', () => {
    const transform = new ResizeTransformation(320, 240);

    expect(transform.project(SIZE)).toEqual({ width: 320, height: 240 });
  });

  it('keeps the aspect ratio when only one side is given', () => {
    expect(new ResizeTransformation(400).project(SIZE)).toEqual({ width: 400, height: 300 });
    expect(new ResizeTransformation(null, 300).project(SIZE)).toEqual({ width: 400, height: 300 });
  });

  it('requires at least one dimension', () => {
    expect(() => new ResizeTransformation()).toThrow(/at least one of width or height/);
    expect(() => new ResizeTransformation(null, null)).toThrow(InvalidTransformationException);
  });

  it('rejects zero, negative, fractional and non-numeric sizes with named errors', () => {
    expect(() => new ResizeTransformation(0)).toThrow(/resize width must be a positive integer/);
    expect(() => new ResizeTransformation(-10)).toThrow(/resize width/);
    expect(() => new ResizeTransformation(3.5)).toThrow(/resize width/);
    expect(() => new ResizeTransformation('320' as any)).toThrow(/resize width/);
    expect(() => new ResizeTransformation(100, NaN)).toThrow(/resize height/);
  });
});

describe('ScaleTransformation', () => {
  it('fits inside the box without cropping', () => {
    expect(new ScaleTransformation(100, 100).project(SIZE)).toEqual({ width: 100, height: 75 });
    expect(new ScaleTransformation(1000, 1000).project(SIZE)).toEqual({ width: 1000, height: 750 });
  });

  it('requires both dimensions as positive integers', () => {
    expect(() => new ScaleTransformation(100, 0)).toThrow(/scale height must be a positive integer/);
    expect(() => new (ScaleTransformation as any)()).toThrow();
  });
});

describe('CropTransformation', () => {
  it('produces exactly the cropped box', () => {
    expect(new CropTransformation(100, 50).project(SIZE)).toEqual({ width: 100, height: 50 });
  });

  it('centres by default and honours explicit coordinates', () => {
    expect(resolveCropOffsets({ width: 100, height: 100, x: null, y: null }, SIZE)).toEqual({ left: 350, top: 250 });
    expect(resolveCropOffsets({ width: 100, height: 100, x: 3, y: 4 }, SIZE)).toEqual({ left: 3, top: 4 });
  });

  it('rejects boxes larger than the image entering the step', () => {
    const crop = new CropTransformation(1000, 100);

    expect(() => crop.validate(SIZE)).toThrow(/Crop of 1000x100 exceeds the 800x600/);
  });

  it('rejects coordinates that reach beyond the image', () => {
    const crop = new CropTransformation(400, 100, 500, 0);

    expect(() => crop.validate(SIZE)).toThrow(/Crop at \(500, 0\) of 400x100 reaches beyond the 800x600/);
  });

  it('validates argument shape', () => {
    expect(() => new CropTransformation(10, 10, -5, 0)).toThrow(/crop x must be a non-negative integer/);
    expect(() => new CropTransformation(10, 10, 0, 1.5)).toThrow(/crop y/);
    expect(() => new CropTransformation(0, 10)).toThrow(/crop width must be a positive integer/);
  });
});

describe('CoverTransformation', () => {
  it('fills the box exactly and remembers the position', () => {
    const cover = new CoverTransformation(100, 100, 'top-left');

    expect(cover.project(SIZE)).toEqual({ width: 100, height: 100 });
    expect(cover.args.position).toBe('top-left');
    expect(new CoverTransformation(2, 2).position).toBe('center');
  });

  it('rejects positions outside the anchor vocabulary', () => {
    expect(() => new CoverTransformation(10, 10, 'north' as any)).toThrow(
      `must be one of ${COVER_POSITIONS.join(', ')}`
    );
  });
});

describe('ContainTransformation', () => {
  it('pads to the exact box with the given background', () => {
    const contain = new ContainTransformation(300, 200, '#ff0000');

    expect(contain.project(SIZE)).toEqual({ width: 300, height: 200 });
    expect(contain.background).toBe('#ff0000');
    expect(new ContainTransformation(10, 10).background).toBe('transparent');
  });

  it('rejects colors the drivers cannot parse', () => {
    expect(() => new ContainTransformation(10, 10, 'not-a-color')).toThrow(/not a supported color/);
    expect(() => new ContainTransformation(10, 10, 123 as any)).toThrow(/must be a color string/);
  });
});

describe('Orient, Flip and Grayscale descriptors', () => {
  it('keep the dimensions unchanged', () => {
    for (const transform of [
      new OrientTransformation(),
      new FlipHorizontallyTransformation(),
      new FlipVerticallyTransformation(),
      new GrayscaleTransformation(),
    ]) {
      expect(transform.project(SIZE)).toEqual(SIZE);
      expect(transform.args).toEqual({});
      expect(() => transform.validate(SIZE)).not.toThrow();
    }
  });

  it('are frozen and register-backed', () => {
    const flip = new FlipVerticallyTransformation();

    expect(Object.isFrozen(flip)).toBe(true);
    expect(Object.isFrozen(flip.args)).toBe(true);
    expect(createTransformation('flipHorizontally').name).toBe('flipHorizontally');
    expect(createTransformation('orient').name).toBe('orient');
    expect(createTransformation('grayscale').name).toBe('grayscale');
  });
});

describe('RotateTransformation', () => {
  it('normalises angles into [0, 360) and swaps dimensions at right angles', () => {
    expect(new RotateTransformation(-90).degrees).toBe(270);
    expect(new RotateTransformation(450).degrees).toBe(90);
    expect(new RotateTransformation(90).project(SIZE)).toEqual({ width: 600, height: 800 });
    expect(new RotateTransformation(270).project(SIZE)).toEqual({ width: 600, height: 800 });
    expect(new RotateTransformation(45).project(SIZE)).toEqual(SIZE);
  });

  it('rejects non-finite rotations and bad backgrounds', () => {
    expect(() => new RotateTransformation(NaN)).toThrow(/finite number of degrees/);
    expect(() => new RotateTransformation('90' as any)).toThrow(/finite number of degrees/);
    expect(() => new RotateTransformation(90, 'blurple')).toThrow(/not a supported color/);
  });
});

describe('Blur and Sharpen transformations', () => {
  it('default to sensible intensities', () => {
    expect(new BlurTransformation().amount).toBe(5);
    expect(new SharpenTransformation().amount).toBe(1);
  });

  it('bound blur amounts to the supported range', () => {
    expect(() => new BlurTransformation(MAX_BLUR_AMOUNT + 1)).toThrow(
      `blur amount must be an integer between 0 and ${MAX_BLUR_AMOUNT}`
    );
    expect(() => new BlurTransformation(-1)).toThrow(/blur amount/);
    expect(() => new BlurTransformation(2.5)).toThrow(/blur amount/);
  });

  it('bound sharpen amounts to the supported range', () => {
    expect(() => new SharpenTransformation(MAX_SHARPEN_AMOUNT + 1)).toThrow(/sharpen amount/);
    expect(() => new SharpenTransformation('strong' as any)).toThrow(/sharpen amount/);
  });

  it('never change dimensions', () => {
    expect(new BlurTransformation(8).project(SIZE)).toEqual(SIZE);
    expect(new SharpenTransformation(3).project(SIZE)).toEqual(SIZE);
  });
});

describe('descriptor immutability', () => {
  it('freezes descriptors and their args so plans cannot drift mid-flight', () => {
    const resize = new ResizeTransformation(10, 20);

    expect(Object.isFrozen(resize)).toBe(true);
    expect(Object.isFrozen(resize.args)).toBe(true);
    expect(() => {
      (resize.args as any).width = 999;
    }).toThrow(TypeError);
    expect(resize.args.width).toBe(10);
  });

  it('projects without mutating the input size', () => {
    const size = { width: 800, height: 600 };
    const projected = new ScaleTransformation(100, 100).project(size);

    expect(size).toEqual({ width: 800, height: 600 });
    expect(projected).not.toBe(size);
  });
});

describe('ImageOutputOptions', () => {
  it('defaults to keeping the input format, quality 80, metadata stripped', () => {
    const options = new ImageOutputOptions();

    expect(options.format).toBeNull();
    expect(options.quality).toBe(DEFAULT_OUTPUT_QUALITY);
    expect(options.metadata).toBe('strip');
    expect(options.toMime('jpeg')).toBe('image/jpeg');
  });

  it('normalises the jpg alias onto jpeg', () => {
    expect(new ImageOutputOptions({ format: 'jpg' }).format).toBe('jpeg');
    expect(normalizeOutputFormat('jpeg')).toBe('jpeg');
    expect(normalizeOutputFormat('jpg')).toBe('jpeg');
  });

  it('rejects unsupported formats naming what is available', () => {
    expect(() => new ImageOutputOptions({ format: 'tga' as any })).toThrow(InvalidOutputOptionsException);
    expect(() => new ImageOutputOptions({ format: 'tga' as any })).toThrow(
      /Available formats: jpeg, png, gif, webp, avif, tiff/
    );
  });

  it('validates quality and metadata modes', () => {
    expect(() => new ImageOutputOptions({ quality: 0 })).toThrow(/quality must be an integer between 1 and 100/);
    expect(() => new ImageOutputOptions({ quality: 101 })).toThrow(/quality/);
    expect(() => new ImageOutputOptions({ quality: 7.5 })).toThrow(/quality/);
    expect(() => new ImageOutputOptions({ metadata: 'author' as any })).toThrow(/preserve, strip/);
  });

  it('treats explicit null format as keep-the-input-format', () => {
    const options = new ImageOutputOptions({ format: 'webp' }).merge({ format: null });

    expect(options.format).toBeNull();
  });

  it('merges immutably', () => {
    const base = new ImageOutputOptions({ format: 'png' });
    const derived = base.withQuality(30).withMetadata('preserve');

    expect(base.quality).toBe(DEFAULT_OUTPUT_QUALITY);
    expect(base.metadata).toBe('strip');
    expect(derived.format).toBe('png');
    expect(derived.quality).toBe(30);
    expect(derived.metadata).toBe('preserve');
    expect(Object.isFrozen(base)).toBe(true);
    expect(Object.isFrozen(derived)).toBe(true);
  });

  it('accepts instances and plain bags through from()', () => {
    const options = new ImageOutputOptions({ quality: 55 });

    expect(ImageOutputOptions.from(options)).toBe(options);
    expect(ImageOutputOptions.from({ quality: 55 }).quality).toBe(55);
    expect(ImageOutputOptions.from().quality).toBe(DEFAULT_OUTPUT_QUALITY);
  });
});

describe('geometry helpers', () => {
  it('fitInside keeps the aspect ratio and never crops', () => {
    expect(fitInside({ width: 800, height: 600 }, 100, 100)).toEqual({ width: 100, height: 75 });
    expect(fitInside({ width: 600, height: 800 }, 100, 100)).toEqual({ width: 75, height: 100 });
  });
});
