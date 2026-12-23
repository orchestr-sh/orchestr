/**
 * DynamicComponent - name validation and sanitization for `<x-dynamic-component>`
 * and data-driven component names.
 *
 * Laravel renders dynamic components by compiling a synthetic template; the
 * orchestr engine instead resolves the evaluated name through the same
 * ComponentResolver as static tags. What must never happen is a runtime
 * name reaching the filesystem unchecked, so names are validated here with
 * the grammar Blade uses (`^[\w\-:.]+$` plus the traversal guards the tag
 * parser applies).
 *
 * Mirrors Illuminate\View\DynamicComponent (the safe-name guarantee).
 */

const DYNAMIC_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** Thrown for component names that could escape the view directories. */
export class InvalidComponentNameError extends Error {
  constructor(name: string) {
    super(`Invalid component name [${name}].`);
    this.name = 'InvalidComponentNameError';
  }
}

/**
 * Validate a dynamic component name. Rejects empty names, path separators
 * and `..` segments; returns the name trimmed.
 */
export function sanitizeComponentName(name: unknown): string {
  const value = typeof name === 'string' ? name.trim() : String(name ?? '').trim();
  if (
    value === '' ||
    !DYNAMIC_NAME_RE.test(value) ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.endsWith(':') ||
    value.endsWith('.')
  ) {
    throw new InvalidComponentNameError(String(name));
  }
  return value;
}

/** Prefix used by the reserved dynamic-component tag. */
export const DYNAMIC_COMPONENT_TAG = 'dynamic-component';
