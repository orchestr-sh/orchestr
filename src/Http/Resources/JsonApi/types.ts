/**
 * JSON:API contracts
 *
 * The member shapes a compliant document is built from, plus the declaration
 * types a resource uses to describe its relationships. Types and constants
 * only - every behaviour lives in the classes that consume them (SRP).
 * Laravel: Illuminate\Http/Resources/JsonApi/*
 */

import type { JsonApiResource } from './JsonApiResource';
import type { RelationResolver } from './RelationResolver';

/**
 * The media type every JSON:API response carries
 * Laravel: JsonApiResource::withResponse()'s header
 */
export const JSON_API_MEDIA_TYPE = 'application/vnd.api+json';

/**
 * A resource identifier: the only members a relationship may point at
 */
export interface ResourceIdentifier {
  type: string;
  id: string;
}

/**
 * The `data` member of a relationship object: identifiers, a lone identifier,
 * or null for an emptied to-one relation
 */
export type RelationshipData = ResourceIdentifier[] | ResourceIdentifier | null;

/**
 * A relationship object rendered inside `relationships`
 */
export interface RelationshipObject {
  data: RelationshipData;
}

/**
 * A resource object: the shape `data` and every `included` entry takes
 */
export interface ResourceObject {
  type: string;
  id: string;
  attributes?: Record<string, any>;
  relationships?: Record<string, RelationshipObject>;
  links?: Record<string, any>;
  meta?: Record<string, any>;
}

/**
 * The `jsonapi` object: version, extensions and profiles
 */
export interface JsonApiObject {
  version?: string;
  ext?: string[];
  profile?: string[];
}

/**
 * The top-level document
 */
export interface JsonApiDocument {
  jsonapi?: JsonApiObject;
  data: ResourceObject | ResourceObject[] | null;
  included?: ResourceObject[];
  links?: Record<string, any>;
  meta?: Record<string, any>;
}

/**
 * What `JsonApiResource.configure()` accepts: version, extensions and
 * profiles land in the `jsonapi` object, meta in the top-level `meta`
 */
export interface JsonApiConfiguration {
  version?: string;
  ext?: string[];
  profile?: string[];
  meta?: Record<string, any>;
}

/**
 * One parsed entry of the `sort` query parameter
 */
export interface SortField {
  field: string;
  direction: 'asc' | 'desc';
}

/**
 * A resource class items of a relationship are rendered through
 */
export type JsonApiResourceClass = new (resource: any) => JsonApiResource;

/**
 * A callback resolving the related value for a relationship
 */
export type RelationshipResolverCallback = (resource: any) => any;

/**
 * How a resource declares one relationship: a relation name (implicit
 * default resolver), a resource class, a resolver callback, or a ready
 * RelationResolver
 */
export type RelationshipDeclaration =
  | RelationResolver
  | RelationshipResolverCallback
  | JsonApiResourceClass
  | string
  | null
  | undefined;

/**
 * How `toRelationships` may return the declarations: keyed by relation name,
 * or as a plain list of names/resolvers
 */
export type RelationshipDeclarations = Record<string, RelationshipDeclaration> | RelationshipDeclaration[];
