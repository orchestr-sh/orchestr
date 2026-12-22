import { Type } from './Type';

/**
 * Number schema type (Laravel: Illuminate\JsonSchema\Types\NumberType).
 */
export class NumberType extends Type {
  /**
   * Set the minimum value (inclusive).
   */
  min(value: number): this {
    this.assertNumber('minimum', value);
    this.setKeyword('minimum', value);

    return this;
  }

  /**
   * Set the maximum value (inclusive).
   */
  max(value: number): this {
    this.assertNumber('maximum', value);
    this.setKeyword('maximum', value);

    return this;
  }

  /**
   * Set the minimum value (exclusive).
   */
  exclusiveMin(value: number): this {
    this.assertNumber('exclusiveMinimum', value);
    this.setKeyword('exclusiveMinimum', value);

    return this;
  }

  /**
   * Set the maximum value (exclusive).
   */
  exclusiveMax(value: number): this {
    this.assertNumber('exclusiveMaximum', value);
    this.setKeyword('exclusiveMaximum', value);

    return this;
  }

  /**
   * Set the number the value must be a multiple of.
   */
  multipleOf(value: number): this {
    this.assertNumber('multipleOf', value);
    this.setKeyword('multipleOf', value);

    return this;
  }

  /**
   * Set the type's default value.
   */
  default(value: number): this {
    this.assertNumber('default', value);
    this.setKeyword('default', value);

    return this;
  }

  schemaType(): string {
    return 'number';
  }
}
