import { JsonSchemaException } from '../Exceptions/JsonSchemaException';
import { Type } from './Type';

/**
 * Object schema type (Laravel: Illuminate\JsonSchema\Types\ObjectType).
 *
 * Property declaration order is preserved (JS objects keep insertion
 * order), matching Laravel's associative-array behaviour for `properties`
 * and the `required` list derived from it.
 */
export class ObjectType extends Type {
  constructor(properties: Record<string, Type> = {}) {
    super();

    this.properties(properties);
  }

  /**
   * Add properties to the object (merged into any existing set, with later
   * declarations of the same key winning).
   */
  properties(properties: Record<string, Type>): this {
    const current = (this.keywords.properties ?? {}) as Record<string, Type>;

    for (const [name, type] of Object.entries(properties)) {
      this.assertType(type, `property [${name}]`);
    }

    this.keywords.properties = { ...current, ...properties };

    return this;
  }

  /**
   * The object's declared properties (a shallow copy).
   */
  getProperties(): Record<string, Type> {
    return { ...((this.keywords.properties ?? {}) as Record<string, Type>) };
  }

  /**
   * Disallow additional properties.
   */
  withoutAdditionalProperties(): this {
    this.keywords.additionalProperties = false;

    return this;
  }

  /**
   * Declare required object keys (the schema-level `required` list).
   *
   * Laravel derives `required` from the per-property `required()` flags;
   * keys that are required but have no declared property are kept here so
   * round-trips never silently drop them (they surface through
   * `required_array_keys` in the derived rules).
   */
  requireKeys(keys: Array<string>): this {
    const current = (this.keywords.requiredKeys ?? []) as Array<string>;

    this.keywords.requiredKeys = [...new Set([...current, ...keys.map(String)])];

    return this;
  }

  /**
   * Set the type's default value.
   */
  default(value: Record<string, unknown>): this {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new JsonSchemaException('The JSON Schema [default] for an object type must be a map.');
    }

    this.setKeyword('default', value);

    return this;
  }

  schemaType(): string {
    return 'object';
  }
}
