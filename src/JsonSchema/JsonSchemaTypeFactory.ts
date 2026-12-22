import type { JsonSchemaContract, SchemaBranches, SchemaProperties } from './Contracts/JsonSchema';
import { AnyOfType } from './Types/AnyOfType';
import { ArrayType } from './Types/ArrayType';
import { BooleanType } from './Types/BooleanType';
import { IntegerType } from './Types/IntegerType';
import { NumberType } from './Types/NumberType';
import { ObjectType } from './Types/ObjectType';
import { StringType } from './Types/StringType';
import { UnionType } from './Types/UnionType';

/**
 * The fluent type factory
 * (Laravel: Illuminate\JsonSchema\JsonSchemaTypeFactory).
 *
 * Closures receive this factory so recursive schemas can declare their
 * children lazily (`object((s) => ({ child: s.object(...) }))`), exactly
 * like Laravel passes the factory into the closure.
 */
export class JsonSchemaTypeFactory implements JsonSchemaContract {
  /**
   * Create a new object schema instance.
   */
  object(properties: SchemaProperties = {}): ObjectType {
    if (typeof properties === 'function') {
      properties = properties(this);
    }

    return new ObjectType(properties);
  }

  /**
   * Create a new array property instance.
   */
  array(): ArrayType {
    return new ArrayType();
  }

  /**
   * Create a new string property instance.
   */
  string(): StringType {
    return new StringType();
  }

  /**
   * Create a new integer property instance.
   */
  integer(): IntegerType {
    return new IntegerType();
  }

  /**
   * Create a new number property instance.
   */
  number(): NumberType {
    return new NumberType();
  }

  /**
   * Create a new boolean property instance.
   */
  boolean(): BooleanType {
    return new BooleanType();
  }

  /**
   * Create a new multi-type union instance.
   */
  union(types: Array<string>): UnionType {
    return new UnionType(types);
  }

  /**
   * Create a new anyOf schema instance.
   */
  anyOf(schemas: SchemaBranches): AnyOfType {
    if (typeof schemas === 'function') {
      schemas = schemas(this);
    }

    return new AnyOfType(schemas);
  }
}
