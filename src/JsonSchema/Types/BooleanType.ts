import { Type } from './Type';

/**
 * Boolean schema type (Laravel: Illuminate\JsonSchema\Types\BooleanType).
 */
export class BooleanType extends Type {
  /**
   * Set the type's default value.
   */
  default(value: boolean): this {
    this.assertBoolean('default', value);
    this.setKeyword('default', value);

    return this;
  }

  schemaType(): string {
    return 'boolean';
  }
}
