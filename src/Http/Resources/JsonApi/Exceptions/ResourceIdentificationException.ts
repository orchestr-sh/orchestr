/**
 * ResourceIdentificationException
 *
 * Raised when a resource cannot produce the `type`/`id` pair a JSON:API
 * resource object is required to carry: the resource implements neither
 * `toId()`/`toType()` nor wraps something they can be derived from.
 * Laravel: Illuminate\Http\Resources\JsonApi\Exceptions\ResourceIdentificationException
 */

/**
 * Laravel's get_debug_type(): a class name for objects, the primitive type
 * otherwise - enough to point at the offending resource in the message
 */
function describe(resource: unknown): string {
  if (resource === null) {
    return 'null';
  }

  if (typeof resource === 'object') {
    const name = (resource as any).constructor?.name;

    if (typeof name === 'string' && name !== '') {
      return name;
    }
  }

  return typeof resource;
}

export class ResourceIdentificationException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResourceIdentificationException';

    // Keep instanceof working when the output is down-levelled
    Object.setPrototypeOf(this, ResourceIdentificationException.prototype);
  }

  /**
   * The resource object's ID could not be determined
   * Laravel: ResourceIdentificationException::attemptingToDetermineIdFor()
   */
  static attemptingToDetermineIdFor(resource: unknown): ResourceIdentificationException {
    return new ResourceIdentificationException(
      `Unable to resolve resource object ID for [${describe(resource)}]. Implement toId() on the resource or wrap a resource that has a getKey() method.`
    );
  }

  /**
   * The resource object's type could not be determined
   * Laravel: ResourceIdentificationException::attemptingToDetermineTypeFor()
   */
  static attemptingToDetermineTypeFor(resource: unknown): ResourceIdentificationException {
    return new ResourceIdentificationException(
      `Unable to resolve resource object type for [${describe(resource)}]. Implement toType() on the resource or wrap a named model.`
    );
  }
}
