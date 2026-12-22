/**
 * JsonApiResource
 *
 * The JSON:API resource layer: a JsonResource subclass whose payload is a
 * compliant resource object (`type`, `id`, `attributes`, `relationships`,
 * `links`, `meta`) instead of a free-form array. A resource declares its
 * parts through toId()/toType()/toAttributes()/toRelationships()/
 * toLinks()/toMeta(); the include paths, sparse fieldsets and sort
 * parameters come from the JsonApiRequest, relationships are compiled
 * through RelationResolvers without ever lazy-loading, and the document
 * itself is assembled by the helpers in ./document.
 * Laravel: Illuminate\Http\Resources\JsonApi\JsonApiResource
 */

import { JsonResponse } from '@/Routing/Responses/JsonResponse';
import { Collection } from '@/Support/Collection';
import type { IncludedEntry, JsonApiDocumentSource } from './document';
import type {
  JsonApiConfiguration,
  JsonApiDocument,
  JsonApiResourceClass,
  RelationshipDeclaration,
  RelationshipDeclarations,
  RelationshipObject,
  ResourceIdentifier,
  ResourceObject,
  SortField,
} from './types';
import { JsonResource, MISSING_VALUE } from '../JsonResource';
import {
  configureJsonApi,
  getMaxRelationshipDepth,
  resetJsonApiConfiguration,
  setMaxRelationshipDepth,
} from './configuration';
import { buildJsonApiDocument, negotiateJsonApiRequest, traverseIncluded, validateSort } from './document';
import { JsonApiQueryException } from './Exceptions/JsonApiQueryException';
import { ResourceIdentificationException } from './Exceptions/ResourceIdentificationException';
import { hasResourceKey, isModelResource, typeForModel, typeForResourceClass } from './Identification';
import { JsonApiRequest } from './JsonApiRequest';
import { RelationResolver, UNLOADED_RELATION } from './RelationResolver';
import { JSON_API_MEDIA_TYPE } from './types';

/**
 * Factory hook the JsonApi index wires once the collection class exists:
 * `JsonApiResource.collection()` cannot import it at the top level without a
 * circular class definition (the collection wraps these resources).
 * Laravel: JsonApiResource::newCollection()
 */
export type JsonApiCollectionFactory = (resource: any, collects: JsonApiResourceClass) => JsonResource;

let collectionFactory: JsonApiCollectionFactory | null = null;

export function registerJsonApiCollectionFactory(factory: JsonApiCollectionFactory): void {
  collectionFactory = factory;
}

export class JsonApiResource extends JsonResource implements JsonApiDocumentSource {
  /**
   * The related resources captured while compiling relationships: the BFS
   * seed for `included`. Public as the seam the collection and the document
   * builder consume.
   * Laravel: ResolvesJsonApiElements::$loadedRelationshipsMap
   * @internal
   */
  public includedEntries: IncludedEntry[] = [];

  /**
   * Whether the request's include/fields/sort parameters shape this
   * resource's document
   * Laravel: ResolvesJsonApiElements::$usesRequestQueryString
   */
  protected usesRequestQueryString: boolean = true;

  /**
   * Whether relationships already loaded on the model render alongside the
   * requested ones - the mode included resources compile in
   * Laravel: ResolvesJsonApiElements::$includesPreviouslyLoadedRelationships
   */
  protected includesPreviouslyLoadedRelationships: boolean = false;

  /**
   * The include paths requested relative to this resource, set when this
   * resource was reached through a relationship
   * Laravel: ResolvesJsonApiElements::$requestedRelationships
   */
  protected requestedRelationships: string[] | null = null;

  /**
   * How many relationship hops away from the primary resource this one
   * sits; rendering stops at the configured maximum relationship depth
   */
  protected relationshipDepth: number = 0;

  /**
   * The fields a `sort` parameter may use, once the resource opts in
   */
  protected sortableFields: string[] | null = null;

  /**
   * Whether compileRelationships() has already run
   */
  private relationshipsCompiled: boolean = false;

  /**
   * The rendered `relationships` member
   */
  private relationshipIdentifiers: Record<string, RelationshipObject> = {};

  /**
   * The declared relationship resolvers, built from toRelationships once
   */
  private resolvers: Map<string, RelationResolver> | null = null;

  /**
   * Configure the JSON:API version, extensions, profiles and top-level
   * meta every document carries
   * Laravel: JsonApiResource::configure()
   */
  static configure(options: JsonApiConfiguration = {}): void {
    configureJsonApi(options);
  }

  /**
   * Set the maximum relationship depth `included` resources may nest to
   * Laravel: ResolvesJsonApiElements::maxRelationshipDepth()
   */
  static maxRelationshipDepth(depth: number): void {
    setMaxRelationshipDepth(depth);
  }

  /**
   * Forget the global JSON:API configuration and depth limit
   * Laravel: JsonApiResource::flushState()
   */
  static flushState(): void {
    resetJsonApiConfiguration();
  }

  /**
   * Wrap a model, list, or paginator in a JSON:API collection of this
   * resource
   * Laravel: JsonApiResource::collection() via newCollection()
   */
  static collection(resource: any): JsonResource {
    if (collectionFactory === null) {
      throw new Error(
        'JSON:API resource collections are not registered: import from "@orchestr-sh/orchestr" or "@/Http/Resources/JsonApi" before calling collection().'
      );
    }

    return collectionFactory(resource, this as unknown as JsonApiResourceClass);
  }

  /**
   * JSON:API documents always nest their primary data under `data`
   * Laravel: JsonApiResource::withoutWrapping() throws
   */
  static withoutWrapping(): void {
    throw new Error(
      'Using withoutWrapping() is not allowed on JSON:API resources: the data member is fixed by the spec.'
    );
  }

  /**
   * @see JsonApiResource.withoutWrapping
   */
  withoutWrapping(): never {
    throw new Error(
      'Using withoutWrapping() is not allowed on JSON:API resources: the data member is fixed by the spec.'
    );
  }

  /**
   * The resource's ID
   * Laravel: JsonApiResource::toId()
   */
  toId(request: JsonApiRequest): string | number | null {
    return null;
  }

  /**
   * The resource's type
   * Laravel: JsonApiResource::toType()
   */
  toType(request: JsonApiRequest): string | null {
    return null;
  }

  /**
   * The resource's attributes: anything toArray() would have rendered
   * Laravel: JsonApiResource::toAttributes()
   */
  toAttributes(request: JsonApiRequest): any {
    return this.toArray(request);
  }

  /**
   * The relationships this resource may render: relation names, resource
   * classes, resolver callbacks, or ready RelationResolvers
   * Laravel: JsonApiResource::toRelationships()
   */
  toRelationships(request: JsonApiRequest): RelationshipDeclarations {
    return {};
  }

  /**
   * The resource object's `links`
   * Laravel: JsonApiResource::toLinks()
   */
  toLinks(request: JsonApiRequest): Record<string, any> {
    return {};
  }

  /**
   * The resource object's `meta`
   * Laravel: JsonApiResource::toMeta()
   */
  toMeta(request: JsonApiRequest): Record<string, any> {
    return {};
  }

  /**
   * Additional top-level document links
   */
  toDocumentLinks(request: JsonApiRequest): Record<string, any> {
    return {};
  }

  /**
   * Additional top-level document meta
   */
  toDocumentMeta(request: JsonApiRequest): Record<string, any> {
    return {};
  }

  /**
   * Indicate that the request's include/fields/sort parameters shape this
   * resource's document
   * Laravel: ResolvesJsonApiElements::respectFieldsAndIncludesInQueryString()
   */
  respectFieldsAndIncludesInQueryString(value: boolean = true): this {
    this.usesRequestQueryString = value;

    return this;
  }

  /**
   * Indicate that relationship loading should ignore the request entirely
   * Laravel: ResolvesJsonApiElements::ignoreFieldsAndIncludesInQueryString()
   */
  ignoreFieldsAndIncludesInQueryString(): this {
    return this.respectFieldsAndIncludesInQueryString(false);
  }

  /**
   * Render relationships already loaded on the model as well as requested
   * ones
   * Laravel: ResolvesJsonApiElements::includePreviouslyLoadedRelationships()
   */
  includePreviouslyLoadedRelationships(): this {
    this.includesPreviouslyLoadedRelationships = true;

    return this;
  }

  /**
   * Resolve the resource's `id`: toId(), the wrapped model's key, or a
   * clear failure
   * Laravel: ResolvesJsonApiElements::resolveResourceIdentifier()
   */
  resolveIdentifier(api: JsonApiRequest): string {
    const declared = this.toId(api);

    if (declared !== null && declared !== undefined && String(declared) !== '') {
      return String(declared);
    }

    if (hasResourceKey(this.resource)) {
      const key = this.resource.getKey();

      if (key !== null && key !== undefined && String(key) !== '') {
        return String(key);
      }
    }

    throw ResourceIdentificationException.attemptingToDetermineIdFor(this);
  }

  /**
   * Resolve the resource's `type`: toType(), the resource class name, the
   * wrapped model's morph alias / class name, or a clear failure
   * Laravel: ResolvesJsonApiElements::resolveResourceType()
   */
  resolveType(api: JsonApiRequest): string {
    const declared = this.toType(api);

    if (declared !== null && declared !== undefined && declared !== '') {
      return declared;
    }

    const ctor = this.constructor as typeof JsonApiResource;

    if (ctor !== JsonApiResource && typeof ctor.name === 'string' && ctor.name !== '') {
      const derived = typeForResourceClass(ctor.name);

      if (derived !== '') {
        return derived;
      }
    }

    if (isModelResource(this.resource)) {
      const derived = typeForModel(this.resource);

      if (derived !== '') {
        return derived;
      }
    }

    throw ResourceIdentificationException.attemptingToDetermineTypeFor(this);
  }

  /**
   * The complete resource object: type, id and the non-empty declaration
   * members
   * Laravel: ResolvesJsonApiElements::resolveResourceObject()
   */
  resolveResourceObject(api: JsonApiRequest): ResourceObject {
    const type = this.resolveType(api);
    const object: ResourceObject = { type, id: this.resolveIdentifier(api) };

    const attributes = this.resolveAttributes(api, type);

    if (attributes !== null && Object.keys(attributes).length > 0) {
      object.attributes = attributes;
    }

    const relationships = this.resolveRelationshipIdentifiers(api);

    if (relationships !== null) {
      object.relationships = relationships;
    }

    const links = this.toLinks(api);

    if (links !== null && typeof links === 'object' && Object.keys(links).length > 0) {
      object.links = links;
    }

    const meta = this.toMeta(api);

    if (meta !== null && typeof meta === 'object' && Object.keys(meta).length > 0) {
      object.meta = meta;
    }

    return object;
  }

  /**
   * The primary data for a document: one resource object for a single
   * resource
   * Laravel: JsonApiResource::resolveResourceData()
   */
  resolveResourceData(api: JsonApiRequest): ResourceObject | ResourceObject[] | null {
    return this.resolveResourceObject(api);
  }

  /**
   * The `included` member: every resource this one references, breadth-
   * first through the relationship map, each type/id once and never the
   * primary resource itself
   * Laravel: ResolvesJsonApiElements::resolveIncludedResourceObjects()
   */
  resolveIncluded(api: JsonApiRequest): ResourceObject[] {
    this.compileRelationships(api);

    const seen = new Set<string>([`${this.resolveType(api)}:${this.resolveIdentifier(api)}`]);

    return traverseIncluded(this.includedEntries, seen, api);
  }

  /**
   * @internal
   */
  resolveDocumentLinks(api: JsonApiRequest): Record<string, any> {
    return { ...this.toDocumentLinks(api) };
  }

  /**
   * @internal
   */
  resolveDocumentMeta(api: JsonApiRequest): Record<string, any> {
    return { ...this.extras(api), ...this.toDocumentMeta(api) };
  }

  /**
   * @internal
   */
  respectsRequestQueryString(): boolean {
    return this.usesRequestQueryString;
  }

  /**
   * Reject query parameters this resource cannot honour
   * @internal
   */
  validateQuery(api: JsonApiRequest): void {
    if (!this.usesRequestQueryString || !api.hasSort()) {
      return;
    }

    validateSort(this.sortableFields, api, this.resolveType(api));
  }

  /**
   * The requested ordering once validated against this resource's opt-in;
   * null when the request carries no sort parameter. Controllers feed the
   * result straight into `orderBy` loops.
   */
  sort(request?: any): SortField[] | null {
    const api = JsonApiRequest.createFrom(request);

    this.validateQuery(api);

    return api.sort();
  }

  /**
   * The resource's fields: toAttributes() resolved through the JsonResource
   * filter, minus keys that belong to declared relationships (they render as
   * identifiers, not attributes), narrowed to the sparse fieldset when the
   * request provided one for this type.
   * Laravel: ResolvesJsonApiElements::resolveResourceAttributes()
   */
  protected resolveAttributes(api: JsonApiRequest, resourceType: string): Record<string, any> | null {
    let data: any = this.toAttributes(api);

    if (data === null || data === undefined || data === MISSING_VALUE) {
      return null;
    }

    if (Array.isArray(data)) {
      const fields: Record<string, any> = {};

      for (const field of data) {
        if (typeof field === 'string') {
          fields[field] = this.resourceValue(field);
        }
      }

      data = fields;
    }

    const filtered = JsonResource.filter(data);

    if (filtered === MISSING_VALUE || filtered === null || typeof filtered !== 'object') {
      return null;
    }

    const relationshipNames = new Set<string>();

    for (const resolver of this.declaredRelationshipResolvers(api).values()) {
      relationshipNames.add(resolver.relationName);
    }

    const sparse =
      this.usesRequestQueryString && api.hasSparseFieldset(resourceType) ? api.sparseFields(resourceType) : null;
    const attributes: Record<string, any> = {};

    for (const [key, value] of Object.entries(filtered)) {
      if (relationshipNames.has(key)) {
        continue;
      }

      if (sparse !== null && !sparse.includes(key)) {
        continue;
      }

      attributes[key] = typeof value === 'function' ? value(api, this.resource) : value;
    }

    return attributes;
  }

  /**
   * Read one attribute off the wrapped resource, the way Laravel's
   * `$this->resource->{$value}` shorthand does
   */
  protected resourceValue(field: string): any {
    if (this.resource !== null && this.resource !== undefined && typeof this.resource.getAttribute === 'function') {
      return this.resource.getAttribute(field);
    }

    return this.resource?.[field];
  }

  /**
   * Normalize toRelationships() declarations into resolvers keyed by
   * relation name
   * Laravel: ResolvesJsonApiElements::compileResourceRelationships()'s map
   */
  protected declaredRelationshipResolvers(api: JsonApiRequest): Map<string, RelationResolver> {
    if (this.resolvers !== null) {
      return this.resolvers;
    }

    const resolvers = new Map<string, RelationResolver>();
    const declared: any = this.toRelationships(api) ?? {};
    const entries: Array<[string, RelationshipDeclaration]> = Array.isArray(declared)
      ? (declared as any[]).map((entry) => {
          if (entry instanceof RelationResolver) {
            return [entry.relationName, entry];
          }

          if (typeof entry === 'string') {
            return [entry, entry];
          }

          throw new Error(
            'JSON:API relationships listed without a name need a relation name or a RelationResolver; use the keyed form for callbacks and resource classes.'
          );
        })
      : Object.entries(declared as Record<string, RelationshipDeclaration>);

    for (const [relationName, declaration] of entries) {
      if (declaration instanceof RelationResolver) {
        resolvers.set(relationName, declaration);
        continue;
      }

      if (typeof declaration === 'string') {
        if (declaration !== relationName) {
          throw new Error(
            `The JSON:API relationship [${relationName}] cannot be declared as the string [${declaration}]: pass the resource class or a resolver callback instead.`
          );
        }

        resolvers.set(relationName, new RelationResolver(relationName));
        continue;
      }

      resolvers.set(relationName, new RelationResolver(relationName, declaration ?? null));
    }

    this.resolvers = resolvers;

    return resolvers;
  }

  /**
   * The include paths driving this resource, relative to it: nested
   * resources use their captured remainders, the root reads the request,
   * and a resource ignoring the request has none.
   * Laravel: ResolvesJsonApiElements::requestedResourceRelationships()
   */
  protected requestDrivenPaths(api: JsonApiRequest): string[] | null {
    if (!this.usesRequestQueryString) {
      return null;
    }

    if (this.requestedRelationships !== null) {
      return this.requestedRelationships;
    }

    return api.includedPaths();
  }

  /**
   * Render the `relationships` member: identifiers for every requested
   * relationship whose value is already loaded
   * Laravel: ResolvesJsonApiElements::resolveResourceRelationshipIdentifiers()
   */
  protected resolveRelationshipIdentifiers(api: JsonApiRequest): Record<string, RelationshipObject> | null {
    this.compileRelationships(api);

    return Object.keys(this.relationshipIdentifiers).length > 0 ? this.relationshipIdentifiers : null;
  }

  /**
   * Compile the relationship identifiers once: validate the requested paths
   * against the declarations, then render an identifier - and a queued
   * `included` entry - per related model. Unloaded relations are skipped;
   * nothing is ever queried here. The collection drives this for its items.
   * Laravel: ResolvesJsonApiElements::compileResourceRelationships()
   * @internal
   */
  compileRelationships(api: JsonApiRequest): void {
    if (this.relationshipsCompiled) {
      return;
    }

    this.relationshipsCompiled = true;

    const resolvers = this.declaredRelationshipResolvers(api);
    const paths = this.requestDrivenPaths(api);

    if (paths !== null) {
      for (const path of paths) {
        const head = path.includes('.') ? path.slice(0, path.indexOf('.')) : path;

        if (!resolvers.has(head)) {
          throw JsonApiQueryException.unknownIncludePath(this.resolveType(api), head, [...resolvers.keys()]);
        }
      }
    }

    // Beyond the maximum relationship depth the resource renders no
    // relationship members, even when the data is loaded
    if (this.relationshipDepth >= getMaxRelationshipDepth()) {
      return;
    }

    const names = new Set<string>();

    if (paths !== null) {
      for (const path of paths) {
        names.add(path.includes('.') ? path.slice(0, path.indexOf('.')) : path);
      }
    }

    if ((this.includesPreviouslyLoadedRelationships || paths === null) && isModelResource(this.resource)) {
      const loaded = typeof this.resource.getRelations === 'function' ? this.resource.getRelations() : {};

      for (const relationName of Object.keys(loaded ?? {})) {
        names.add(relationName);
      }
    }

    for (const [relationName, resolver] of resolvers) {
      if (!names.has(relationName)) {
        continue;
      }

      const resolved = resolver.handle(this.resource);

      if (resolved === UNLOADED_RELATION || resolved === MISSING_VALUE) {
        continue;
      }

      this.relationshipIdentifiers[relationName] = this.renderRelationship(
        resolver,
        resolved,
        this.nestedPathsFor(api, relationName),
        api
      );
    }
  }

  /**
   * The include remainders requested beneath one relationship, already
   * trimmed to the maximum relationship depth
   */
  private nestedPathsFor(api: JsonApiRequest, relationName: string): string[] {
    if (this.requestedRelationships !== null) {
      return this.requestedRelationships
        .filter((path) => path.startsWith(`${relationName}.`))
        .map((path) => path.slice(relationName.length + 1))
        .filter((path) => path !== '');
    }

    return api.sparseIncluded(relationName);
  }

  /**
   * One relationship's `data`: identifiers per related model, a lone
   * identifier, or null for an emptied to-one relation
   * Laravel: ResolvesJsonApiElements::compileResourceRelationshipUsingResolver()
   */
  private renderRelationship(
    resolver: RelationResolver,
    resolved: any,
    nestedPaths: string[],
    api: JsonApiRequest
  ): RelationshipObject {
    if (resolved === null || resolved === undefined) {
      return { data: null };
    }

    const related = this.normalizeRelated(resolved);

    if (related !== null) {
      return { data: related.map((model: any) => this.recordIdentifier(resolver, model, nestedPaths, api)) };
    }

    return { data: this.recordIdentifier(resolver, resolved, nestedPaths, api) };
  }

  /**
   * Related values arrive as model collections, plain lists, or one model
   */
  private normalizeRelated(resolved: any): any[] | null {
    if (resolved instanceof Collection) {
      return resolved.all();
    }

    if (Array.isArray(resolved)) {
      return resolved;
    }

    return null;
  }

  /**
   * Build the related resource, queue it for `included`, and hand back its
   * identifier
   */
  private recordIdentifier(
    resolver: RelationResolver,
    model: any,
    nestedPaths: string[],
    api: JsonApiRequest
  ): ResourceIdentifier {
    const ResourceClass = (resolver.resourceClass() ??
      (JsonApiResource as unknown as JsonApiResourceClass)) as JsonApiResourceClass;
    const related = new ResourceClass(model);

    related.requestedRelationships = nestedPaths.filter((path) => path !== '');
    related.includesPreviouslyLoadedRelationships = true;
    related.usesRequestQueryString = this.usesRequestQueryString;
    related.relationshipDepth = this.relationshipDepth + 1;

    const type = related.resolveType(api);
    const id = related.resolveIdentifier(api);

    this.includedEntries.push({ resource: related, type, id });

    return { type, id };
  }

  /**
   * Resolve the resource to its document data member
   * Laravel: JsonApiResource::resolve()
   */
  override resolve(request?: any): JsonApiDocument {
    const api = JsonApiRequest.createFrom(request);

    return { data: this.resolveResourceData(api) };
  }

  /**
   * The full JSON:API document this resource responds with
   * Laravel: JsonResource::toResponse() + JsonApiResource::with()
   */
  override toJSONPayload(request?: any): JsonApiDocument {
    const api = JsonApiRequest.createFrom(request);

    negotiateJsonApiRequest(api);

    return buildJsonApiDocument(this, api);
  }

  /**
   * Build the HTTP response: the document under the JSON:API media type
   * Laravel: JsonApiResource::withResponse()
   */
  override response(request?: any): JsonResponse {
    const api = JsonApiRequest.createFrom(request);

    negotiateJsonApiRequest(api);

    return new JsonResponse(buildJsonApiDocument(this, api), 200, { 'Content-Type': JSON_API_MEDIA_TYPE });
  }
}
