import { Type } from './Type';

/**
 * Integer schema type (Laravel: Illuminate\JsonSchema\Types\IntegerType).
 */
export class IntegerType extends Type {
  /**
   * Set the minimum value (inclusive).
   */
  min(value: number): this {
    this.assertInteger('minimum', value);
    this.setKeyword('minimum', value);

    return this;
  }

  /**
   * Set the maximum value (inclusive).
   */
  max(value: number): this {
    this.assertInteger('maximum', value);
    this.setKeyword('maximum', value);

    return this;
  }

  /**
   * Set the minimum value (exclusive).
   */
  exclusiveMin(value: number): this {
    this.assertInteger('exclusiveMinimum', value);
    this.setKeyword('exclusiveMinimum', value);

    return this;
  }

  /**
   * Set the maximum value (exclusive).
   */
  exclusiveMax(value: number): this {
    this.assertInteger('exclusiveMaximum', value);
    this.setKeyword('exclusiveMaximum', value);

    return this;
  }

  /**
   * Set the number the value must be a multiple of.
   */
  multipleOf(value: number): this {
    this.assertInteger('multipleOf', value);
    this.setKeyword('multipleOf', value);

    return this;
  }

  /**
   * Set the type's default value.
   */
  default(value: number): this {
    this.assertInteger('default', value);
    this.setKeyword('default', value);

    return this;
  }

  schemaType(): string {
    return 'integer';
  }
}
