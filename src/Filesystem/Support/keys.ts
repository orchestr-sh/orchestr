/**
 * Disk key helpers
 *
 * Path normalisation shared by every adapter: disk-relative keys always use
 * forward slashes, never start with a slash, and never climb out of the
 * root with a `..` segment (rejected with PathTraversalException). Keeping
 * the rules in one place guarantees the local and cloud disks normalise and
 * reject paths identically.
 */

import { PathTraversalException } from '../PathTraversalException';

/**
 * Normalise a disk-relative key: convert backslashes to slashes and strip
 * leading slashes without touching `..` (assertSafeKey rejects those
 * explicitly)
 */
export function normalizeKey(key: string): string {
  return String(key ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
}

/**
 * Normalise a disk-relative key and reject any `..` segment
 */
export function assertSafeKey(key: string): string {
  const normalized = normalizeKey(key);

  if (normalized.split('/').some((segment) => segment === '..')) {
    throw new PathTraversalException(key);
  }

  return normalized;
}

/**
 * A path segment-wise percent-encode: safe for object keys and URL paths
 * while keeping `/` as the directory separator
 */
export function encodeObjectKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}
