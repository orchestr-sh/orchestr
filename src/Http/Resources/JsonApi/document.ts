/**
 * JSON:API document assembly
 *
 * The formatting half of the JsonApi layer, kept out of the resources so
 * they own declarations and relationship compilation only (SRP): including
 * the resource objects through the relationship map breadth-first,
 * suppressing duplicates, validating sparse fieldsets and sort parameters,
 * and assembling the top-level `jsonapi` / `data` / `included` / `links` /
 * `meta` document.
 * Laravel: ResolvesJsonApiElements::resolveIncludedResourceObjects() and
 * the resource's with()/resolve() plumbing
 */

import type { JsonApiRequest } from './JsonApiRequest';
import type { JsonApiResource } from './JsonApiResource';
import type { JsonApiDocument, ResourceObject, SortField } from './types';
import { jsonApiObject, jsonApiTopLevelMeta } from './configuration';
import { JsonApiNotAcceptableException } from './Exceptions/JsonApiNotAcceptableException';
import { JsonApiQueryException } from './Exceptions/JsonApiQueryException';
import { JSON_API_MEDIA_TYPE } from './types';

/**
 * One related resource captured while compiling relationships: the resource
 * to render for `included`, and the identifier its parent references
 * @internal
 */
export interface IncludedEntry {
  resource: JsonApiResource;
  type: string;
  id: string;
}

/**
 * Everything a document is built from; both JsonApiResource and its
 * collection implement it
 * @internal
 */
export interface JsonApiDocumentSource {
  /**
   * The primary data: one resource object or a list of them
   */
  resolveResourceData(api: JsonApiRequest): ResourceObject | ResourceObject[] | null;

  /**
   * The `included` resource objects, already deduplicated
   */
  resolveIncluded(api: JsonApiRequest): ResourceObject[];

  /**
   * Top-level `links` beyond pagination
   */
  resolveDocumentLinks(api: JsonApiRequest): Record<string, any>;

  /**
   * Top-level `meta`: configured meta, the with()/additional() bags, hooks
   */
  resolveDocumentMeta(api: JsonApiRequest): Record<string, any>;

  /**
   * Whether query-string parsing (fields validation) applies here
   */
  respectsRequestQueryString(): boolean;

  /**
   * Request-driven errors this source can raise (sort opt-in today)
   */
  validateQuery(api: JsonApiRequest): void;
}

/**
 * Deduplicate resource objects by their type and id - the identity a
 * JSON:API document keys every resource object by
 */
export function dedupeIncluded(objects: ResourceObject[]): ResourceObject[] {
  const seen = new Set<string>();
  const unique: ResourceObject[] = [];

  for (const object of objects) {
    const key = `${object.type}:${object.id}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    unique.push(object);
  }

  return unique;
}

/**
 * Walk the relationship entries breadth-first, resolving each related
 * resource into a full resource object and queueing its own relationships,
 * visiting every type/id once.
 * Laravel: the loadedRelationshipsMap loop in resolveIncludedResourceObjects()
 */
export function traverseIncluded(seeds: IncludedEntry[], seenKeys: Set<string>, api: JsonApiRequest): ResourceObject[] {
  const queue: IncludedEntry[] = [...seeds];
  const objects: ResourceObject[] = [];
  let index = 0;

  while (index < queue.length) {
    const entry = queue[index++];
    const key = `${entry.type}:${entry.id}`;

    if (seenKeys.has(key)) {
      continue;
    }

    seenKeys.add(key);

    const resource = entry.resource.includePreviouslyLoadedRelationships();
    const object = resource.resolveResourceObject(api);

    queue.push(...resource.includedEntries);
    objects.push(object);
  }

  return objects;
}

/**
 * Every resource type appearing in a document's data and included members
 */
export function documentTypes(data: ResourceObject | ResourceObject[] | null, included: ResourceObject[]): Set<string> {
  const types = new Set<string>();

  for (const object of Array.isArray(data) ? data : data === null ? [] : [data]) {
    types.add(object.type);
  }

  for (const object of included) {
    types.add(object.type);
  }

  return types;
}

/**
 * Reject sparse fieldsets provided for types the document never renders
 */
export function validateFieldsets(api: JsonApiRequest, types: Set<string>): void {
  const unknown = api.fieldsetTypes().filter((type) => !types.has(type));

  if (unknown.length > 0) {
    throw JsonApiQueryException.unknownFieldsetTypes(unknown, [...types]);
  }
}

/**
 * Reject sort requests unless the resource opted in, and sort fields outside
 * the allow list
 */
export function validateSort(allowed: string[] | null, api: JsonApiRequest, resourceType: string): void {
  if (!api.hasSort()) {
    return;
  }

  if (allowed === null || allowed.length === 0) {
    throw JsonApiQueryException.sortNotSupported(resourceType);
  }

  for (const entry of (api.sort() ?? []) as SortField[]) {
    if (!allowed.includes(entry.field)) {
      throw JsonApiQueryException.unknownSortField(resourceType, entry.field, allowed);
    }
  }
}

/**
 * Reject requests whose Accept header cannot carry a JSON:API document
 * Laravel: the 406 media-type negotiation around JsonApi responses
 */
export function negotiateJsonApiRequest(api: JsonApiRequest): void {
  if (!api.acceptsMediaType(JSON_API_MEDIA_TYPE)) {
    throw JsonApiNotAcceptableException.forAcceptHeader(api.accept());
  }
}

/**
 * Assemble the top-level document: `jsonapi` when configured, then data,
 * included, links and meta - empty members stay out entirely.
 */
export function assembleDocument(parts: {
  data: ResourceObject | ResourceObject[] | null;
  included?: ResourceObject[];
  links?: Record<string, any>;
  meta?: Record<string, any>;
}): JsonApiDocument {
  const document = {} as JsonApiDocument;

  const jsonapi = jsonApiObject();

  if (jsonapi !== null) {
    document.jsonapi = jsonapi;
  }

  document.data = parts.data;

  const included = dedupeIncluded(parts.included ?? []);

  if (included.length > 0) {
    document.included = included;
  }

  const links = parts.links ?? {};

  if (Object.keys(links).length > 0) {
    document.links = links;
  }

  const meta = { ...jsonApiTopLevelMeta(), ...(parts.meta ?? {}) };

  if (Object.keys(meta).length > 0) {
    document.meta = meta;
  }

  return document;
}

/**
 * Build the whole document from a source: query validation first, then data,
 * included and the top-level members.
 */
export function buildJsonApiDocument(source: JsonApiDocumentSource, api: JsonApiRequest): JsonApiDocument {
  source.validateQuery(api);

  const data = source.resolveResourceData(api);
  const included = source.resolveIncluded(api);
  const hasData = Array.isArray(data) ? data.length > 0 : data !== null;

  if (source.respectsRequestQueryString() && hasData) {
    validateFieldsets(api, documentTypes(data, included));
  }

  return assembleDocument({
    data,
    included,
    links: source.resolveDocumentLinks(api),
    meta: source.resolveDocumentMeta(api),
  });
}
