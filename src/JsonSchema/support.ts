/**
 * Internal helpers shared by the JsonSchema component.
 *
 * The Laravel implementation works on PHP arrays and leans on helpers like
 * `is_array`, `array_is_list` and `!==` array comparison; this module ports
 * the handful of value-shape checks the (de)serializer and rule converter
 * need on top of plain JavaScript values.
 */

/**
 * A raw JSON Schema fragment (Laravel: `array<string, mixed>`).
 */
export type SchemaArray = Record<string, unknown>;

/**
 * The maximum number of schema fragments that may be expanded when
 * deserializing, serializing or building rules
 * (Laravel: JsonSchema::MAX_NODES).
 */
export const MAX_NODES = 20000;

/**
 * Whether the value is a plain object - the JavaScript stand-in for a PHP
 * associative array (Laravel: `is_array($value)` on schema fragments).
 */
export function isPlainObject(value: unknown): value is SchemaArray {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Strict deep equality used by the `$ref`/`oneOf` sibling conflict checks,
 * mirroring PHP's `!==` comparison for arrays (key order is irrelevant,
 * scalars compare by value and type).
 */
export function deepStrictEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepStrictEqual(item, b[index]));
  }

  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);

    return keys.length === Object.keys(b).length && keys.every((key) => key in b && deepStrictEqual(a[key], b[key]));
  }

  return false;
}

/**
 * Normalize a value so that objects with the keys in different order
 * compare equal (Laravel: `DistinctArrayItems::normalize` sorting every
 * object's keys before strict comparison).
 */
export function normalizeSchemaValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeSchemaValue);
  }

  if (isPlainObject(value)) {
    const sorted: SchemaArray = {};

    for (const key of Object.keys(value).sort()) {
      sorted[key] = normalizeSchemaValue(value[key]);
    }

    return sorted;
  }

  return value;
}

/**
 * A deterministic string form for a normalized value, used as the identity
 * in uniqueness/enum sets (JavaScript has no `===` for structures).
 */
export function stableKey(value: unknown): string {
  return JSON.stringify(normalizeSchemaValue(value)) ?? String(value);
}
