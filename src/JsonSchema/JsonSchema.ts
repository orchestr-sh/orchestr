import type { JsonSchemaContract, SchemaBranches, SchemaProperties } from './Contracts/JsonSchema';
import type { AnyOfType } from './Types/AnyOfType';
import type { ArrayType } from './Types/ArrayType';
import type { BooleanType } from './Types/BooleanType';
import type { IntegerType } from './Types/IntegerType';
import type { NumberType } from './Types/NumberType';
import type { ObjectType } from './Types/ObjectType';
import type { StringType } from './Types/StringType';
import type { Type } from './Types/Type';
import type { UnionType } from './Types/UnionType';
import { Deserializer } from './Deserializer';
import { JsonSchemaTypeFactory } from './JsonSchemaTypeFactory';
import { MAX_NODES, type SchemaArray } from './support';
import { ValidationRules, type DerivedRule } from './ValidationRules';

/**
 * JsonSchema - Laravel's fluent JSON Schema definition surface
 * (Laravel: Illuminate\JsonSchema\JsonSchema).
 *
 * The static factory methods proxy to a JsonSchemaTypeFactory (Laravel
 * routes them through __callStatic), while fromArray()/rules() bridge the
 * schema subset into types and framework validation rules.
 */
export class JsonSchema {
  /**
   * The maximum number of schema fragments that may be expanded when
   * deserializing, serializing or building rules.
   */
  static readonly MAX_NODES = MAX_NODES;

  /**
   * The factory all fluent entry points delegate to.
   */
  private static factory: JsonSchemaContract = new JsonSchemaTypeFactory();

  /**
   * Build an object schema type.
   */
  static object(properties: SchemaProperties = {}): ObjectType {
    return JsonSchema.factory.object(properties);
  }

  /**
   * Build an array schema type.
   */
  static array(): ArrayType {
    return JsonSchema.factory.array();
  }

  /**
   * Build a string schema type.
   */
  static string(): StringType {
    return JsonSchema.factory.string();
  }

  /**
   * Build an integer schema type.
   */
  static integer(): IntegerType {
    return JsonSchema.factory.integer();
  }

  /**
   * Build a number schema type.
   */
  static number(): NumberType {
    return JsonSchema.factory.number();
  }

  /**
   * Build a boolean schema type.
   */
  static boolean(): BooleanType {
    return JsonSchema.factory.boolean();
  }

  /**
   * Build a multi-type union schema.
   */
  static union(types: Array<string>): UnionType {
    return JsonSchema.factory.union(types);
  }

  /**
   * Build an anyOf composition schema.
   */
  static anyOf(schemas: SchemaBranches): AnyOfType {
    return JsonSchema.factory.anyOf(schemas);
  }

  /**
   * Build a type from a raw array of the Laravel-supported JSON Schema subset.
   *
   * @throws \Illuminate\JsonSchema\Exceptions\JsonSchemaException
   */
  static fromArray(schema: SchemaArray): Type {
    return Deserializer.deserialize(schema);
  }

  /**
   * Get the Laravel validation rules for the properties of the given object
   * schema.
   *
   * @throws \Illuminate\JsonSchema\Exceptions\JsonSchemaException
   */
  static rules(schema: Type | SchemaArray): Record<string, Array<DerivedRule>> {
    return ValidationRules.for(schema);
  }
}
