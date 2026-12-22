/**
 * RelationResolver
 *
 * One declared JSON:API relationship: the relation name, how its related
 * value is reached (a default already-loaded-relation read or a user
 * callback), and - once known - the resource class the related models render
 * through. Resolution never queries: the default reader hands over loaded
 * relations only and reports unloaded ones with the UNLOADED_RELATION
 * sentinel so the resource can omit them instead of lazy loading.
 * Laravel: Illuminate\Http\Resources\JsonApi\RelationResolver
 */

import type { JsonApiResourceClass, RelationshipResolverCallback } from './types';
import { JsonResource } from '../JsonResource';
import { ResourceCollection } from '../ResourceCollection';
import { isModelResource } from './Identification';
import { JsonApiResource } from './JsonApiResource';

/**
 * The sentinel a default resolver returns when the relation was never
 * loaded - there is no value to render and nothing may be queried for one
 */
export const UNLOADED_RELATION = Symbol('orchestr.jsonapi.relation_unloaded');

/**
 * @internal
 */
export class RelationResolver {
  /**
   * The relation name this resolver reads off the parent resource
   */
  public relationName: string;

  /**
   * The resource class related models render through, when one is declared
   * or discovered while unwrapping a resolved value
   */
  public relationResourceClass: JsonApiResourceClass | null = null;

  /**
   * How the related value is reached
   */
  public relationResolver: RelationshipResolverCallback;

  constructor(relationName: string, declaration?: RelationshipResolverCallback | JsonApiResourceClass | null) {
    this.relationName = relationName;

    if (typeof declaration === 'function' && RelationResolver.isResourceClass(declaration)) {
      this.relationResourceClass = declaration as JsonApiResourceClass;
      this.relationResolver = (resource: any) => this.readLoadedRelation(resource);
      return;
    }

    if (typeof declaration === 'function') {
      this.relationResolver = declaration as RelationshipResolverCallback;
      return;
    }

    this.relationResolver = (resource: any) => this.readLoadedRelation(resource);
  }

  /**
   * Whether the callable is a JsonApiResource class rather than a plain
   * resolver callback
   */
  private static isResourceClass(candidate: Function): boolean {
    return candidate === (JsonApiResource as unknown as Function) || candidate.prototype instanceof JsonApiResource;
  }

  /**
   * The default resolver: hand over the relation when the model already
   * loaded it, report it unloaded otherwise - never query
   */
  private readLoadedRelation(resource: any): any {
    if (isModelResource(resource) && resource.relationLoaded(this.relationName)) {
      return resource.getRelation(this.relationName);
    }

    return UNLOADED_RELATION;
  }

  /**
   * Resolve the relation's value for a parent resource: models, a list of
   * models, or null. Resource wrappers are unwrapped to their models, and
   * the class they carry becomes the relationship's resource class.
   * Laravel: RelationResolver::handle()
   */
  public handle(resource: any): any {
    const resolved = this.relationResolver(resource);

    if (resolved instanceof ResourceCollection) {
      this.relationResourceClass ??= resolved.collects() as JsonApiResourceClass | null;

      return resolved
        .items()
        .all()
        .map((item: any) => (item instanceof JsonResource ? item.resource : item));
    }

    if (resolved instanceof JsonApiResource) {
      this.relationResourceClass ??= resolved.constructor as JsonApiResourceClass;

      return resolved.resource;
    }

    if (resolved instanceof JsonResource) {
      return resolved.resource;
    }

    return resolved;
  }

  /**
   * The resource class related models render through, once known
   * Laravel: RelationResolver::resourceClass()
   */
  public resourceClass(): JsonApiResourceClass | null {
    return this.relationResourceClass;
  }
}
