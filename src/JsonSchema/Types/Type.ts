import { JsonSchemaException } from '../Exceptions/JsonSchemaException';
import { Serializer } from '../Serializer';

/**
 * The base JSON Schema type (Laravel: Illuminate\JsonSchema\Types\Type).
 *
 * Every concrete type carries its JSON Schema keywords in an internal bag
 * (`required`, `nullable`, `title`, ... plus the type-specific constraints)
 * and describes its own `type` keyword through schemaType(), so the
 * Serializer never branches on concrete classes: adding a keyword or a new
 * type only means extending this class (OCP). The bag mirrors the PHP
 * implementation's object properties, which the Serializer reads directly.
 */
export abstract class Type {
  /**
   * The JSON Schema keywords currently set on this type; `null` values are
   * dropped at serialization time, exactly like Laravel's `array_filter`.
   */
  protected keywords: Record<string, unknown> = {};

  /**
   * Indicate that the type is required.
   */
  required(required: boolean = true): this {
    this.keywords.required = required || null;

    return this;
  }

  /**
   * Indicate that the type is nullable.
   */
  nullable(nullable: boolean = true): this {
    this.keywords.nullable = nullable || null;

    return this;
  }

  /**
   * Set the type's title.
   */
  title(title: string): this {
    this.assertString('title', title);
    this.keywords.title = title;

    return this;
  }

  /**
   * Set the type's description.
   */
  description(description: string): this {
    this.assertString('description', description);
    this.keywords.description = description;

    return this;
  }

  /**
   * Restrict the value to one of the provided enumerated values.
   *
   * Accepts an array of values or a TypeScript enum object (the stand-in
   * for Laravel's backed enum class-strings, whose `cases()` the PHP
   * implementation maps to their values).
   */
  enum(values: Array<unknown> | Record<string, string | number>): this {
    if (!Array.isArray(values)) {
      if (values === null || typeof values !== 'object') {
        throw new JsonSchemaException('The enum values must be an array of values or an enum object.');
      }

      // Numeric enums reverse-map values to names; keep the declaration side only...
      values = Object.entries(values)
        .filter(([key]) => !/^\d+$/.test(key))
        .map(([, value]) => value);
    }

    // Keep order and allow complex values (arrays / objects) without forcing uniqueness...
    this.keywords.enum = [...values];

    return this;
  }

  /**
   * Assign the `default` keyword without the per-type value checks.
   *
   * The typed `default()` setters live on each concrete type (Laravel
   * assigns the property directly from the Deserializer for the same
   * reason); this is the entry point the Deserializer uses.
   */
  assignDefault(value: unknown): this {
    this.keywords.default = value;

    return this;
  }

  /**
   * The value of the schema's `type` keyword: a single name, a list of
   * names (multi-type unions), or null for types that express themselves
   * through other composition keywords (anyOf).
   */
  abstract schemaType(): string | string[] | null;

  /**
   * The raw keyword bag, copied so callers cannot mutate the type through
   * it (the Serializer consumes this; Laravel reads the object properties).
   */
  attributes(): Record<string, unknown> {
    return { ...this.keywords };
  }

  /**
   * Convert the type to its JSON Schema array form.
   */
  toArray(): Record<string, unknown> {
    return Serializer.serialize(this);
  }

  /**
   * Convert the type to its pretty-printed JSON string form
   * (Laravel: Type::__toString()).
   */
  toString(): string {
    return JSON.stringify(this.toArray(), null, 2) ?? '';
  }

  /**
   * Let JSON.stringify(type) produce the schema array form as well.
   */
  toJSON(): Record<string, unknown> {
    return this.toArray();
  }

  /**
   * Set a constraint keyword on the bag.
   */
  protected setKeyword(keyword: string, value: unknown): void {
    this.keywords[keyword] = value;
  }

  /**
   * Reject non-string values for string keywords (Laravel casts silently;
   * Orchestr surfaces malformed input instead of dropping it).
   */
  protected assertString(keyword: string, value: unknown): void {
    if (typeof value !== 'string') {
      throw new JsonSchemaException(`The JSON Schema [${keyword}] constraint must be a string.`);
    }
  }

  /**
   * Reject non-integer values for integer keywords.
   */
  protected assertInteger(keyword: string, value: unknown): void {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new JsonSchemaException(`The JSON Schema [${keyword}] constraint must be an integer.`);
    }
  }

  /**
   * Reject non-number values for numeric keywords.
   */
  protected assertNumber(keyword: string, value: unknown): void {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new JsonSchemaException(`The JSON Schema [${keyword}] constraint must be a number.`);
    }
  }

  /**
   * Reject non-boolean values for boolean keywords.
   */
  protected assertBoolean(keyword: string, value: unknown): void {
    if (typeof value !== 'boolean') {
      throw new JsonSchemaException(`The JSON Schema [${keyword}] constraint must be a boolean.`);
    }
  }

  /**
   * Reject values that are not JSON Schema types where a nested schema is
   * expected (e.g. `array.items(...)` called with a raw array).
   */
  protected assertType(value: unknown, context: string): asserts value is Type {
    if (!(value instanceof Type)) {
      throw new JsonSchemaException(`The JSON Schema ${context} must be a JsonSchema type.`);
    }
  }
}
