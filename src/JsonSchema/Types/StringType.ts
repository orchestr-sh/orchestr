import { Type } from './Type';

/**
 * String schema type (Laravel: Illuminate\JsonSchema\Types\StringType).
 */
export class StringType extends Type {
  /**
   * Set the minimum length (inclusive).
   */
  min(value: number): this {
    this.assertInteger('minLength', value);
    this.setKeyword('minLength', value);

    return this;
  }

  /**
   * Set the maximum length (inclusive).
   */
  max(value: number): this {
    this.assertInteger('maxLength', value);
    this.setKeyword('maxLength', value);

    return this;
  }

  /**
   * Set the pattern the value must satisfy (delimiter-free ECMA regex,
   * like every JSON Schema `pattern`).
   */
  pattern(value: string): this {
    this.assertString('pattern', value);
    this.setKeyword('pattern', value);

    return this;
  }

  /**
   * Set the format of the string.
   *
   * {@link https://json-schema.org/understanding-json-schema/reference/type#built-in-formats}
   */
  format(value: string): this {
    this.assertString('format', value);
    this.setKeyword('format', value);

    return this;
  }

  /**
   * Set the type's default value.
   */
  default(value: string): this {
    this.assertString('default', value);
    this.setKeyword('default', value);

    return this;
  }

  schemaType(): string {
    return 'string';
  }
}
