/**
 * JsonApiQueryException
 *
 * The 400-class errors a JSON:API request can provoke: an include path that
 * no resource declares, a sparse fieldset naming a type the document never
 * renders, or a sort request the resource has not opted into. Each factory
 * names the offending value and the accepted ones so the client can fix the
 * query without guessing.
 * Laravel: the spec's 400 responses for include/fields/sort (§7.5)
 */

import { HttpException } from '@/Foundation/Exceptions/HttpException';

export class JsonApiQueryException extends HttpException {
  constructor(message: string, headers: Record<string, string> = {}) {
    super(400, message, headers);
    this.name = 'JsonApiQueryException';

    // Keep instanceof working when the output is down-levelled
    Object.setPrototypeOf(this, JsonApiQueryException.prototype);
  }

  /**
   * An `include` path names a relationship the resource does not declare
   */
  static unknownIncludePath(resourceType: string, relationship: string, declared: string[]): JsonApiQueryException {
    const listed = declared.length > 0 ? ` It declares: ${declared.join(', ')}.` : ' It declares no relationships.';

    return new JsonApiQueryException(
      `The requested JSON:API include path [${relationship}] is not supported by resource type [${resourceType}].${listed}`
    );
  }

  /**
   * A `fields[type]` parameter names a type the document never renders
   */
  static unknownFieldsetTypes(unknown: string[], known: string[]): JsonApiQueryException {
    const listed =
      known.length > 0 ? ` The document renders: ${known.join(', ')}.` : ' The document renders no resource types.';

    return new JsonApiQueryException(
      `The JSON:API fieldset type(s) [${unknown.join(', ')}] do not match any resource type in the document.${listed}`
    );
  }

  /**
   * A `sort` parameter was sent to a resource that has not opted in
   */
  static sortNotSupported(resourceType: string): JsonApiQueryException {
    return new JsonApiQueryException(
      `Resource type [${resourceType}] does not support sorting; declare its sortable fields with the "sortableFields" property before accepting a sort parameter.`
    );
  }

  /**
   * A `sort` entry names a field outside the resource's allow list
   */
  static unknownSortField(resourceType: string, field: string, allowed: string[]): JsonApiQueryException {
    return new JsonApiQueryException(
      `The JSON:API sort field [${field}] is not supported by resource type [${resourceType}]. It supports: ${allowed.join(', ')}.`
    );
  }
}
