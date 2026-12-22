import type { JsonSchemaTypeFactory } from '../JsonSchemaTypeFactory';
import type { AnyOfType } from '../Types/AnyOfType';
import type { ArrayType } from '../Types/ArrayType';
import type { BooleanType } from '../Types/BooleanType';
import type { IntegerType } from '../Types/IntegerType';
import type { NumberType } from '../Types/NumberType';
import type { ObjectType } from '../Types/ObjectType';
import type { StringType } from '../Types/StringType';
import type { Type } from '../Types/Type';
import type { UnionType } from '../Types/UnionType';

/**
 * Properties for an object schema: a plain map, or a closure receiving the
 * factory so recursive definitions can build their children lazily
 * (Laravel passes `Closure(JsonSchemaTypeFactory): array`).
 */
export type SchemaProperties = Record<string, Type> | ((factory: JsonSchemaTypeFactory) => Record<string, Type>);

/**
 * Branches for an anyOf schema: a plain list, or a closure for recursive
 * definitions.
 */
export type SchemaBranches = Array<Type> | ((factory: JsonSchemaTypeFactory) => Array<Type>);

/**
 * The type-factory contract
 * (Laravel: Illuminate\Contracts\JsonSchema\JsonSchema).
 *
 * Anything able to mint the fluent schema types satisfies it; the concrete
 * JsonSchemaTypeFactory is the default implementation, and the closure
 * inputs above receive this contract so user-land factories can swap in.
 */
export interface JsonSchemaContract {
  /**
   * Create a new object schema instance.
   */
  object(properties?: SchemaProperties): ObjectType;

  /**
   * Create a new array property instance.
   */
  array(): ArrayType;

  /**
   * Create a new string property instance.
   */
  string(): StringType;

  /**
   * Create a new integer property instance.
   */
  integer(): IntegerType;

  /**
   * Create a new number property instance.
   */
  number(): NumberType;

  /**
   * Create a new boolean property instance.
   */
  boolean(): BooleanType;

  /**
   * Create a new multi-type union instance.
   */
  union(types: Array<string>): UnionType;

  /**
   * Create a new anyOf schema instance.
   */
  anyOf(schemas: SchemaBranches): AnyOfType;
}
