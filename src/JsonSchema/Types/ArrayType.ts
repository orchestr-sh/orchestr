import { JsonSchemaException } from '../Exceptions/JsonSchemaException';
import { Type } from './Type';

/**
 * Array schema type (Laravel: Illuminate\JsonSchema\Types\ArrayType).
 */
export class ArrayType extends Type {
  /**
   * Set the minimum number of items (inclusive).
   */
  min(value: number): this {
    this.assertInteger('minItems', value);
    this.setKeyword('minItems', value);

    return this;
  }

  /**
   * Set the maximum number of items (inclusive).
   */
  max(value: number): this {
    this.assertInteger('maxItems', value);
    this.setKeyword('maxItems', value);

    return this;
  }

  /**
   * Set the schema for array items.
   */
  items(type: Type): this {
    this.assertType(type, '[items]');
    this.setKeyword('items', type);

    return this;
  }

  /**
   * Indicate that the array items must be unique.
   */
  unique(unique: boolean = true): this {
    this.assertBoolean('uniqueItems', unique);
    this.setKeyword('uniqueItems', unique || null);

    return this;
  }

  /**
   * Set the type's default value.
   */
  default(value: Array<unknown>): this {
    if (!Array.isArray(value)) {
      throw new JsonSchemaException('The JSON Schema [default] for an array type must be a list.');
    }

    this.setKeyword('default', value);

    return this;
  }

  schemaType(): string {
    return 'array';
  }
}
