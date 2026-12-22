/**
 * JsonSchema Module
 *
 * Laravel 13's JSON Schema component ported to TypeScript: define schemas
 * fluently, (de)serialize the supported subset, and derive framework
 * validation rules from them.
 */

// Core
export { JsonSchema } from './JsonSchema';
export { JsonSchemaTypeFactory } from './JsonSchemaTypeFactory';
export { Deserializer } from './Deserializer';
export { Serializer } from './Serializer';
export { ValidationRules } from './ValidationRules';
export type { DerivedRule } from './ValidationRules';

// Contracts
export type { JsonSchemaContract, SchemaBranches, SchemaProperties } from './Contracts/JsonSchema';

// Exceptions
export { JsonSchemaException } from './Exceptions/JsonSchemaException';

// Types
export {
  Type,
  StringType,
  IntegerType,
  NumberType,
  BooleanType,
  ArrayType,
  ObjectType,
  UnionType,
  AnyOfType,
  UNION_SUPPORTED_TYPES,
} from './Types';

// Custom validation rules used by the derived rule sets
export { DistinctArrayItems, MatchesAnyOf, MatchesEnum, RejectAdditionalProperties, RejectEmptyString } from './Rules';

// Shared schema-value helpers and limits
export { MAX_NODES, isPlainObject } from './support';
export type { SchemaArray } from './support';
