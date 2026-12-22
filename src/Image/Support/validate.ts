/**
 * Transformation argument validation - every descriptor funnels its arguments
 * through these guards so a bad resize dimension, crop coordinate, rotation,
 * blur/sharpen amount or background color fails at declaration time with a
 * message that names the argument.
 */

import { InvalidTransformationException } from '../Exceptions/InvalidTransformationException';

/**
 * Cover-placement positions, aligned with the anchor vocabulary drivers use
 */
export const COVER_POSITIONS = [
  'center',
  'top',
  'right',
  'bottom',
  'left',
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
] as const;

export type CoverPosition = (typeof COVER_POSITIONS)[number];

/**
 * A required positive integer dimension (resize/scale/crop/cover/contain
 * widths and heights)
 */
export function requireDimension(value: unknown, label: string): number {
  const parsed = optionalDimension(value, label);

  if (parsed === null) {
    throw new InvalidTransformationException(`${label} must be a positive integer, received ${describe(value)}.`);
  }

  return parsed;
}

/**
 * An optional positive integer dimension: null and undefined both mean
 * "keep the proportional value"
 */
export function optionalDimension(value: unknown, label: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new InvalidTransformationException(`${label} must be a positive integer, received ${describe(value)}.`);
  }

  return value;
}

/**
 * A required integer within a closed range (blur/sharpen amounts)
 */
export function requireBoundedInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new InvalidTransformationException(
      `${label} must be an integer between ${min} and ${max}, received ${describe(value)}.`
    );
  }

  return value;
}

/**
 * A rotation in degrees: any finite number, negative angles allowed,
 * normalised into [0, 360)
 */
export function normalizeDegrees(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new InvalidTransformationException(
      `${label} must be a finite number of degrees, received ${describe(value)}.`
    );
  }

  return ((value % 360) + 360) % 360;
}

/**
 * A non-negative integer coordinate (crop offsets); null means "centre"
 */
export function optionalCoordinate(value: unknown, label: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new InvalidTransformationException(`${label} must be a non-negative integer, received ${describe(value)}.`);
  }

  return value;
}

/**
 * A cover position from COVER_POSITIONS
 */
export function requirePosition(value: unknown, label: string): CoverPosition {
  if (typeof value !== 'string' || !(COVER_POSITIONS as readonly string[]).includes(value)) {
    throw new InvalidTransformationException(
      `${label} must be one of ${COVER_POSITIONS.join(', ')}, received ${describe(value)}.`
    );
  }

  return value as CoverPosition;
}

const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_COLOR = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:1|0(?:\.\d+)?)\s*)?\)$/i;
const NAMED_COLORS = new Set(['transparent', 'black', 'white', 'red', 'green', 'blue']);

/**
 * A background color for contain/rotate padding: hex, rgb()/rgba() or one of
 * the small set of names drivers agree on
 */
export function normalizeColor(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new InvalidTransformationException(`${label} must be a color string, received ${describe(value)}.`);
  }

  const trimmed = value.trim();

  if (HEX_COLOR.test(trimmed) || RGB_COLOR.test(trimmed) || NAMED_COLORS.has(trimmed.toLowerCase())) {
    return trimmed;
  }

  throw new InvalidTransformationException(
    `${label} received "${value}", which is not a supported color. Use a hex value like "#ff0000" or "#ff000080", an rgb()/rgba() triple, or one of ${Array.from(NAMED_COLORS).join(', ')}.`
  );
}

function describe(value: unknown): string {
  if (typeof value === 'number') {
    return String(value);
  }

  if (typeof value === 'string') {
    return JSON.stringify(value);
  }

  return String(value);
}
