/**
 * JSON:API configuration store
 *
 * The package-level settings every document is assembled from: the `jsonapi`
 * member (version, extensions, profiles), the configured top-level meta, and
 * the maximum relationship depth. A module store rather than static fields on
 * the resource class keeps the request parser and the document builder able
 * to read it without importing (and circularly extending) the resource.
 * Laravel: JsonApiResource::$jsonApiInformation /::$maxRelationshipDepth
 */

import type { JsonApiConfiguration, JsonApiObject } from './types';

/**
 * Laravel: JsonApiResource::$maxRelationshipDepth
 */
const DEFAULT_MAX_RELATIONSHIP_DEPTH = 5;

let configuration: JsonApiConfiguration = {};

let maxRelationshipDepth: number = DEFAULT_MAX_RELATIONSHIP_DEPTH;

/**
 * Replace the global JSON:API configuration
 * Laravel: JsonApiResource::configure()
 */
export function configureJsonApi(options: JsonApiConfiguration = {}): void {
  configuration = {
    version: options.version,
    ext: options.ext ?? [],
    profile: options.profile ?? [],
    meta: options.meta ?? {},
  };
}

/**
 * The `jsonapi` object the documents should carry, or null when nothing was
 * configured (the member is then left out entirely)
 */
export function jsonApiObject(): JsonApiObject | null {
  const object: JsonApiObject = {};

  if (typeof configuration.version === 'string' && configuration.version !== '') {
    object.version = configuration.version;
  }

  if (Array.isArray(configuration.ext) && configuration.ext.length > 0) {
    object.ext = [...configuration.ext];
  }

  if (Array.isArray(configuration.profile) && configuration.profile.length > 0) {
    object.profile = [...configuration.profile];
  }

  return Object.keys(object).length > 0 ? object : null;
}

/**
 * The configured top-level meta merged into every document
 */
export function jsonApiTopLevelMeta(): Record<string, any> {
  return { ...(configuration.meta ?? {}) };
}

/**
 * Set the maximum relationship depth included resources may nest to
 * Laravel: JsonApiResource::maxRelationshipDepth()
 */
export function setMaxRelationshipDepth(depth: number): void {
  maxRelationshipDepth = Math.max(0, Math.floor(depth));
}

/**
 * The current maximum relationship depth
 */
export function getMaxRelationshipDepth(): number {
  return maxRelationshipDepth;
}

/**
 * Forget every configured value - the state reset tests and long-running
 * processes need between documents
 * Laravel: JsonApiResource::flushState()
 */
export function resetJsonApiConfiguration(): void {
  configuration = {};
  maxRelationshipDepth = DEFAULT_MAX_RELATIONSHIP_DEPTH;
}
