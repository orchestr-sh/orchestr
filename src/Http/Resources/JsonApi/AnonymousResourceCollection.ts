/**
 * AnonymousResourceCollection (JSON:API)
 *
 * What `PostResource.collection($posts)` hands back in the JSON:API layer:
 * every item mapped through the resource class into a resource object, the
 * items' relationships merged into one deduplicated `included` list, and -
 * when the wrapped value is a paginator - pagination exposed through the
 * JSON:API top-level `links` and `meta` members instead of Laravel's plain
 * JSON shapes.
 * Laravel: Illuminate\Http\Resources\JsonApi\AnonymousResourceCollection
 */

import { CursorPaginator } from '@/Pagination/CursorPaginator';
import { LengthAwarePaginator } from '@/Pagination/LengthAwarePaginator';
import { JsonResponse } from '@/Routing/Responses/JsonResponse';
import type { IncludedEntry, JsonApiDocumentSource } from './document';
import type { JsonApiDocument, JsonApiResourceClass, ResourceObject, SortField } from './types';
import { AnonymousResourceCollection as JsonAnonymousResourceCollection } from '../AnonymousResourceCollection';
import { JsonResource } from '../JsonResource';
import { buildJsonApiDocument, negotiateJsonApiRequest, traverseIncluded, validateSort } from './document';
import { typeForResourceClass } from './Identification';
import { JsonApiRequest } from './JsonApiRequest';
import { JsonApiResource, registerJsonApiCollectionFactory } from './JsonApiResource';
import { JSON_API_MEDIA_TYPE } from './types';

export class AnonymousResourceCollection extends JsonAnonymousResourceCollection implements JsonApiDocumentSource {
  /**
   * Whether the request's include/fields/sort parameters shape the items
   */
  protected usesRequestQueryString: boolean = true;

  /**
   * The fields a `sort` parameter may use, once the collection opts in
   */
  protected sortableFields: string[] | null = null;

  /**
   * The items wrapped in their resource class, kept per request so data,
   * included and pagination all read the same compiled resources
   */
  private materialized: JsonApiResource[] | null = null;

  private materializedApi: JsonApiRequest | null = null;

  /**
   * The relationships items may render, for collections declaring them at
   * the top level (items receive them through their own resource classes)
   */
  toDocumentLinks(request: JsonApiRequest): Record<string, any> {
    return {};
  }

  /**
   * Top-level document meta beyond configuration and pagination
   */
  toDocumentMeta(request: JsonApiRequest): Record<string, any> {
    return {};
  }

  /**
   * Indicate that the request's query string shapes the items' documents
   * Laravel: ResolvesJsonApiElements::respectFieldsAndIncludesInQueryString()
   */
  respectFieldsAndIncludesInQueryString(value: boolean = true): this {
    this.usesRequestQueryString = value;
    this.materialized = null;

    return this;
  }

  /**
   * @see respectFieldsAndIncludesInQueryString
   */
  ignoreFieldsAndIncludesInQueryString(): this {
    return this.respectFieldsAndIncludesInQueryString(false);
  }

  /**
   * The items, each wrapped in the collection's resource class and primed
   * with the collection's query-string preference
   */
  resources(api: JsonApiRequest): JsonApiResource[] {
    if (this.materialized !== null && this.materializedApi === api) {
      return this.materialized;
    }

    const collects = (this.collectsWith() ??
      (JsonApiResource as unknown as JsonApiResourceClass)) as JsonApiResourceClass;

    const wrapped = this.resolveItems()
      .all()
      .map((item: any): JsonApiResource => {
        if (item instanceof JsonApiResource) {
          return item;
        }

        const source = item instanceof JsonResource ? item.resource : item;
        const resource = new collects(source);

        return resource.respectFieldsAndIncludesInQueryString(this.usesRequestQueryString);
      });

    this.materialized = wrapped;
    this.materializedApi = api;

    return wrapped;
  }

  /**
   * The primary data: one resource object per item
   * Laravel: JsonApi\AnonymousResourceCollection::toAttributes()
   */
  resolveResourceData(api: JsonApiRequest): ResourceObject[] {
    return this.resources(api).map((resource) => resource.resolveResourceObject(api));
  }

  /**
   * Every resource the items reference, once across the whole document and
   * never one of the items themselves
   */
  resolveIncluded(api: JsonApiRequest): ResourceObject[] {
    const resources = this.resources(api);
    const seeds: IncludedEntry[] = [];
    const seen = new Set<string>();

    for (const resource of resources) {
      resource.compileRelationships(api);
      seeds.push(...resource.includedEntries);
      seen.add(`${resource.resolveType(api)}:${resource.resolveIdentifier(api)}`);
    }

    return traverseIncluded(seeds, seen, api);
  }

  /**
   * Pagination links under the JSON:API member names: first/prev/next/last
   * (plus self, and last for cursor pages) merged with toDocumentLinks()
   * Laravel: PaginatedResourceResponse::paginationInformation()
   */
  resolveDocumentLinks(api: JsonApiRequest): Record<string, any> {
    const links: Record<string, any> = { ...this.toDocumentLinks(api) };
    const paginator = this.paginated();

    if (paginator === null) {
      return links;
    }

    if (paginator instanceof CursorPaginator) {
      return Object.assign(links, paginator.links());
    }

    links.self = paginator.url(paginator.currentPage);
    links.first = paginator.url(1);
    links.prev = paginator.previousPageUrl();
    links.next = paginator.nextPageUrl();

    if (paginator instanceof LengthAwarePaginator) {
      links.last = paginator.url(paginator.lastPage);
    }

    return links;
  }

  /**
   * Pagination meta (current page, window bounds, totals or cursors) merged
   * with the configured meta, the with()/additional() bags and
   * toDocumentMeta()
   * Laravel: PaginatedResourceResponse::paginationInformation()
   */
  resolveDocumentMeta(api: JsonApiRequest): Record<string, any> {
    const meta: Record<string, any> = { ...this.userData(), ...this.toDocumentMeta(api) };
    const paginator = this.paginated();

    if (paginator instanceof LengthAwarePaginator) {
      Object.assign(meta, {
        current_page: paginator.currentPage,
        from: paginator.from,
        to: paginator.to,
        per_page: paginator.perPage,
        last_page: paginator.lastPage,
        total: paginator.total,
      });
    } else if (paginator instanceof CursorPaginator) {
      Object.assign(meta, paginator.meta(), { path: paginator.getPath(), per_page: paginator.perPage });
    } else if (paginator !== null) {
      Object.assign(meta, {
        current_page: paginator.currentPage,
        from: paginator.from,
        to: paginator.to,
        per_page: paginator.perPage,
      });
    }

    return meta;
  }

  /**
   * @internal
   */
  respectsRequestQueryString(): boolean {
    return this.usesRequestQueryString;
  }

  /**
   * Reject query parameters this collection cannot honour
   * @internal
   */
  validateQuery(api: JsonApiRequest): void {
    if (!this.usesRequestQueryString || !api.hasSort()) {
      return;
    }

    validateSort(this.sortableFields, api, this.resourceTypeHint());
  }

  /**
   * The requested ordering once validated against the collection's opt-in
   */
  sort(request?: any): SortField[] | null {
    const api = JsonApiRequest.createFrom(request);

    this.validateQuery(api);

    return api.sort();
  }

  /**
   * The resource type sort errors name: the collected class's derived type
   */
  private resourceTypeHint(): string {
    const collects = this.collectsWith();

    if (collects === null) {
      return 'resource';
    }

    return typeForResourceClass(collects.name) || 'resource';
  }

  /**
   * Resolve the collection to its document data member
   */
  override resolve(request?: any): JsonApiDocument {
    const api = JsonApiRequest.createFrom(request);

    return { data: this.resolveResourceData(api) };
  }

  /**
   * The full JSON:API document this collection responds with
   */
  override toJSONPayload(request?: any): JsonApiDocument {
    const api = JsonApiRequest.createFrom(request);

    negotiateJsonApiRequest(api);

    return buildJsonApiDocument(this, api);
  }

  /**
   * Build the HTTP response: the document under the JSON:API media type
   */
  override response(request?: any): JsonResponse {
    const api = JsonApiRequest.createFrom(request);

    negotiateJsonApiRequest(api);

    return new JsonResponse(buildJsonApiDocument(this, api), 200, { 'Content-Type': JSON_API_MEDIA_TYPE });
  }
}

// JsonApiResource.collection() builds these; the registration lives on the
// leaf of the module graph so no class extends one that is still evaluating.
registerJsonApiCollectionFactory((resource, collects) => new AnonymousResourceCollection(resource, collects));
