/**
 * JsonApiRequest
 *
 * The JSON:API view of an HTTP request: it parses the `include` query
 * parameter into relationship paths, `fields[type]` into sparse fieldsets,
 * and `sort` into ordered fields - each parsed lazily and cached, the way
 * Laravel's JsonApiRequest caches its sparse bags. Validation against what a
 * resource actually declares lives with the resources; this class owns
 * parsing only (SRP).
 * Laravel: Illuminate\Http\Resources\JsonApi\JsonApiRequest
 */

import { currentRequestQuery } from '@/Pagination/PaginationContext';
import type { SortField } from './types';
import { getMaxRelationshipDepth } from './configuration';

/**
 * Split a comma-separated query value, tolering the array shape repeated
 * parameters and bracket-list parsers produce
 */
function toList(value: any): string[] {
  if (value === null || value === undefined) {
    return [];
  }

  const raw = Array.isArray(value) ? value : [value];

  const items: string[] = [];

  for (const entry of raw) {
    if (typeof entry !== 'string') {
      continue;
    }

    for (const part of entry.split(',')) {
      const trimmed = part.trim();

      if (trimmed !== '') {
        items.push(trimmed);
      }
    }
  }

  return items;
}

/**
 * The query parameters behind a request value: a Request instance carries
 * them in `query`, plain records are their own parameter bag, and with no
 * request at all the ambient current-request query is used.
 */
function paramsFrom(request: any): Record<string, any> {
  if (request === null || request === undefined) {
    return currentRequestQuery();
  }

  if (typeof request === 'object') {
    if (request.query !== null && typeof request.query === 'object' && !Array.isArray(request.query)) {
      return request.query as Record<string, any>;
    }

    return request as Record<string, any>;
  }

  return {};
}

export class JsonApiRequest {
  /**
   * The query parameters the JSON:API members are parsed from
   */
  public readonly params: Record<string, any>;

  /**
   * The request headers, when the source carried any
   */
  public readonly headers: Record<string, string | string[] | undefined>;

  private fieldsetCache: Map<string, string[]> | null = null;

  private includeCache: string[] | null = null;

  private nestedIncludeCache: Map<string, string[]> | null = null;

  private sortCache: SortField[] | null | undefined = undefined;

  constructor(params: Record<string, any> = {}, headers: Record<string, string | string[] | undefined> = {}) {
    this.params = params;
    this.headers = headers;
  }

  /**
   * The JSON:API request view of any request-shaped value (or the ambient
   * request when none is given)
   * Laravel: JsonApiRequest::createFrom()
   */
  static createFrom(request?: any): JsonApiRequest {
    if (request instanceof JsonApiRequest) {
      return request;
    }

    const headers =
      request !== null && typeof request === 'object' && request.headers !== null && typeof request.headers === 'object'
        ? (request.headers as Record<string, string | string[] | undefined>)
        : {};

    return new JsonApiRequest(paramsFrom(request), headers);
  }

  /**
   * The requested `include` paths, verbatim and in order
   */
  includedPaths(): string[] {
    if (this.includeCache === null) {
      const seen = new Set<string>();

      for (const path of toList(this.params.include)) {
        seen.add(path);
      }

      this.includeCache = [...seen];
    }

    return this.includeCache;
  }

  /**
   * The relationship paths requested beneath `key`, trimmed to the maximum
   * relationship depth (the key itself counts as the first hop)
   * Laravel: JsonApiRequest::sparseIncluded()
   */
  sparseIncluded(key?: string): string[] {
    if (typeof key === 'string') {
      this.nestedIncludeCache ??= this.groupIncludedPaths();

      return this.nestedIncludeCache.get(key) ?? [];
    }

    const heads: string[] = [];

    for (const path of this.includedPaths()) {
      const head = path.includes('.') ? path.slice(0, path.indexOf('.')) : path;

      if (!heads.includes(head)) {
        heads.push(head);
      }
    }

    return heads;
  }

  /**
   * Include paths grouped by their first segment, remainders truncated to
   * the configured maximum relationship depth
   */
  private groupIncludedPaths(): Map<string, string[]> {
    const depth = Math.max(0, getMaxRelationshipDepth() - 1);
    const groups = new Map<string, string[]>();

    for (const path of this.includedPaths()) {
      if (!path.includes('.')) {
        groups.set(path, groups.get(path) ?? []);
        continue;
      }

      const head = path.slice(0, path.indexOf('.'));
      const remainder = path.slice(head.length + 1);

      const truncated = remainder.split('.').slice(0, depth).join('.');

      if (truncated === '') {
        groups.set(head, groups.get(head) ?? []);
        continue;
      }

      const bucket = groups.get(head) ?? [];

      if (!bucket.includes(truncated)) {
        bucket.push(truncated);
      }

      groups.set(head, bucket);
    }

    return groups;
  }

  /**
   * The sparse fieldset for a resource type, empty when none was given
   * Laravel: JsonApiRequest::sparseFields()
   */
  sparseFields(type: string): string[] {
    return this.fieldsets().get(type) ?? [];
  }

  /**
   * Whether the request asked for a sparse fieldset for the type at all
   * Laravel: JsonApiRequest::hasSparseFieldset()
   */
  hasSparseFieldset(type: string): boolean {
    return this.fieldsets().has(type);
  }

  /**
   * Every resource type a fieldset was provided for
   */
  fieldsetTypes(): string[] {
    return [...this.fieldsets().keys()];
  }

  /**
   * Parse `fields[type]=a,b` and the nested `fields: { type: 'a,b' }` shapes
   * into one keyed bag
   */
  private fieldsets(): Map<string, string[]> {
    if (this.fieldsetCache !== null) {
      return this.fieldsetCache;
    }

    const fieldsets = new Map<string, string[]>();

    const merge = (type: string, value: any): void => {
      const fields = toList(value);

      if (fields.length === 0 && !fieldsets.has(type)) {
        fieldsets.set(type, []);
        return;
      }

      fieldsets.set(type, [...(fieldsets.get(type) ?? []), ...fields]);
    };

    const nested = this.params.fields;

    if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
      for (const [type, value] of Object.entries(nested as Record<string, any>)) {
        merge(type.replace(/\[\]$/u, ''), value);
      }
    }

    for (const [key, value] of Object.entries(this.params)) {
      const match = /^fields\[(.+?)\](?:\[\])?$/u.exec(key);

      if (match !== null) {
        merge(match[1], value);
      }
    }

    this.fieldsetCache = fieldsets;

    return fieldsets;
  }

  /**
   * Whether the request carries a `sort` parameter
   */
  hasSort(): boolean {
    return this.sort() !== null;
  }

  /**
   * The parsed `sort` entries: a leading `-` means descending. Null when
   * the request did not ask for any ordering.
   */
  sort(): SortField[] | null {
    if (this.sortCache !== undefined) {
      return this.sortCache;
    }

    const entries = toList(this.params.sort);

    this.sortCache =
      entries.length === 0
        ? null
        : entries.map((entry) =>
            entry.startsWith('-')
              ? { field: entry.slice(1), direction: 'desc' as const }
              : { field: entry, direction: 'asc' as const }
          );

    return this.sortCache;
  }

  /**
   * The request's Accept header as one string, empty when absent
   */
  accept(): string {
    const raw = this.headers.accept ?? this.headers.Accept;

    if (Array.isArray(raw)) {
      return raw.join(',');
    }

    return typeof raw === 'string' ? raw : '';
  }

  /**
   * Whether the request accepts the given media type. Missing or empty Accept
   * headers accept everything; wildcards and application/json (the closest
   * JSON family members) also pass.
   */
  acceptsMediaType(mediaType: string): boolean {
    const accept = this.accept();

    if (accept === '') {
      return true;
    }

    const wanted = mediaType.toLowerCase();

    return accept
      .split(',')
      .map((entry) => entry.split(';')[0].trim().toLowerCase())
      .some(
        (entry) => entry === wanted || entry === '*/*' || entry === 'application/*' || entry === 'application/json'
      );
  }
}
