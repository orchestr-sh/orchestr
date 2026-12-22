/**
 * JSON:API resource stub. `{{ type }}` carries the class-derived resource
 * type (PostResource → posts) so the generated file is immediately
 * spec-compliant.
 *
 * Laravel: Illuminate\Foundation\Console\ResourceMakeCommand's json-api mode.
 */
export default `/**
 * {{ class }}
 *
 * Namespace: {{ namespace }}
 */

import { JsonApiResource, JsonApiRequest } from '@orchestr-sh/orchestr';

export class {{ class }} extends JsonApiResource {
  /**
   * The JSON:API resource type.
   * Laravel: JsonApiResource::toType()
   */
  toType(request: JsonApiRequest): string {
    return '{{ type }}';
  }

  /**
   * The JSON:API resource id.
   * Laravel: JsonApiResource::toId()
   */
  toId(request: JsonApiRequest): string | number | null {
    return this.resource.getKey();
  }

  /**
   * The resource's attributes.
   * Laravel: JsonApiResource::toAttributes()
   */
  toAttributes(request: JsonApiRequest): Record<string, any> {
    return {
      // Example: title: this.resource.getAttribute('title'),
    };
  }

  /**
   * The relationships this resource may render. They only appear once the
   * request includes them and the query loaded them.
   * Laravel: JsonApiResource::toRelationships()
   */
  toRelationships(request: JsonApiRequest): Record<string, any> {
    return {
      // Example: author: AuthorResource,
    };
  }
}
`;
