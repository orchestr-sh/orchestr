import { JsonSchemaException } from './Exceptions/JsonSchemaException';
import { MAX_NODES, deepStrictEqual, isPlainObject, type SchemaArray } from './support';
import { AnyOfType } from './Types/AnyOfType';
import { ArrayType } from './Types/ArrayType';
import { BooleanType } from './Types/BooleanType';
import { IntegerType } from './Types/IntegerType';
import { NumberType } from './Types/NumberType';
import { ObjectType } from './Types/ObjectType';
import { StringType } from './Types/StringType';
import { Type } from './Types/Type';
import { UnionType } from './Types/UnionType';

/**
 * Keywords every fragment may carry next to its type constraints.
 */
const COMMON_KEYWORDS = ['type', 'title', 'description', 'enum', 'default'];

/**
 * Metadata/documentation keywords the deserializer accepts without mapping
 * them onto a type.
 */
const IGNORED_KEYWORDS = ['$schema', '$id', '$defs', 'definitions'];

/**
 * The constraint keywords each resolved type understands, used both to
 * allow the right keywords and to point at the owning type when a
 * constraint is attached to the wrong one (registry-driven, OCP).
 */
const TYPE_KEYWORDS: Record<string, Array<string>> = {
  string: ['minLength', 'maxLength', 'pattern', 'format'],
  integer: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
  number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
  boolean: [],
  array: ['items', 'minItems', 'maxItems', 'uniqueItems'],
  object: ['properties', 'required', 'additionalProperties'],
};

/**
 * Every type-specific keyword and the type(s) it belongs to, powering the
 * actionable "wrong type" rejection messages.
 */
const KEYWORD_OWNERS: Record<string, string> = Object.fromEntries(
  Object.entries(TYPE_KEYWORDS).flatMap(([type, keywords]) => keywords.map((keyword) => [keyword, type]))
);

/**
 * Turns raw JSON Schema arrays into the fluent type tree
 * (Laravel: Illuminate\JsonSchema\Deserializer).
 *
 * Ported from Laravel 13 with two deliberate tightenings the ticket asks
 * for: unsupported or malformed keywords throw actionable exceptions
 * instead of being silently dropped, and recursive `"$ref"` chains plus
 * the fragment budget are bounded so self-referential or oversized
 * schemas fail cleanly instead of overflowing the stack.
 */
export class Deserializer {
  /**
   * The maximum depth of chained local "$ref" resolution.
   */
  protected static MAX_REF_DEPTH = 64;

  /**
   * The number of schema fragments expanded so far.
   */
  protected nodes = 0;

  /**
   * The cache of resolved local "$ref" targets, keyed by reference.
   */
  protected refCache: Record<string, SchemaArray> = {};

  /**
   * @param root The root schema being deserialized (used to resolve local $refs).
   */
  constructor(protected root: SchemaArray) {}

  /**
   * Deserialize the Laravel-supported JSON Schema subset into a type.
   *
   * @throws JsonSchemaException
   */
  static deserialize(schema: SchemaArray): Type {
    return new Deserializer(schema).build(schema);
  }

  /**
   * Build a type from the given schema fragment.
   *
   * @throws JsonSchemaException
   */
  protected build(schema: SchemaArray, refs: Array<string> = []): Type {
    if (++this.nodes > MAX_NODES) {
      throw new JsonSchemaException(
        `The JSON Schema is too large to deserialize; it expands beyond [${MAX_NODES}] fragments.`
      );
    }

    let [current, nextRefs] = this.resolveRef(schema, refs);

    const composition = this.buildAnyOfComposition(current, nextRefs);

    if (composition !== null) {
      // A composition cannot carry a `type` or `oneOf` sibling: Laravel
      // ignores them, we reject instead of silently dropping keywords...
      this.assertSupportedKeywords(current, new Set(['anyOf', 'title', 'description', 'enum', 'default']));
      this.applyCommon(composition, current);

      return composition;
    }

    const [normalized, nullableFromUnion, unionRefs] = this.normalizeUnions(current, nextRefs);

    current = normalized;
    nextRefs = unionRefs;

    const [name, nullableFromType] = this.resolveType(current);

    let type: Type;

    if (Array.isArray(name)) {
      this.ensureUnionConstraintsAreSupported(current);
      this.assertSupportedKeywords(current, new Set(COMMON_KEYWORDS));

      type = new UnionType(name);
    } else {
      this.assertSupportedKeywords(current, new Set([...COMMON_KEYWORDS, ...(TYPE_KEYWORDS[name] ?? [])]));

      switch (name) {
        case 'object':
          type = this.buildObject(current, nextRefs);
          break;
        case 'array':
          type = this.buildArray(current, nextRefs);
          break;
        case 'string':
          type = this.buildString(current);
          break;
        case 'integer':
          type = this.buildInteger(current);
          break;
        case 'number':
          type = this.buildNumber(current);
          break;
        case 'boolean':
          type = new BooleanType();
          break;
        default:
          throw new JsonSchemaException(`Unsupported JSON Schema type [${name}].`);
      }
    }

    this.applyCommon(type, current);

    if (nullableFromUnion || nullableFromType) {
      type.nullable();
    }

    return type;
  }

  /**
   * Build an anyOf composition unless it is the existing nullable
   * single-schema form.
   *
   * @throws JsonSchemaException
   */
  protected buildAnyOfComposition(schema: SchemaArray, refs: Array<string> = []): AnyOfType | null {
    const branches = schema['anyOf'];

    if (!Array.isArray(branches)) {
      return null;
    }

    let nullable = false;
    const entries: Array<[SchemaArray, Array<string>]> = [];

    for (const branch of branches) {
      if (!isPlainObject(branch)) {
        throw new JsonSchemaException(
          'Unable to represent the schema for an anyOf branch; boolean schemas are not supported.'
        );
      }

      const [resolved, branchRefs] = this.resolveRef(branch, refs);

      if (this.isNullBranch(resolved)) {
        nullable = true;
      } else {
        entries.push([resolved, branchRefs]);
      }
    }

    if (nullable && entries.length === 1) {
      return null;
    }

    const type = new AnyOfType(entries.map(([branch, branchRefs]) => this.build(branch, branchRefs)));

    if (nullable) {
      type.nullable();
    }

    return type;
  }

  /**
   * Build an object type from the given schema fragment.
   *
   * @throws JsonSchemaException
   */
  protected buildObject(schema: SchemaArray, refs: Array<string> = []): ObjectType {
    const properties: Record<string, Type> = {};
    const requiredRaw = schema['required'];

    if (requiredRaw !== undefined && requiredRaw !== null && !Array.isArray(requiredRaw)) {
      throw new JsonSchemaException('The JSON Schema [required] constraint must be a list of key names.');
    }

    const requiredList: Array<string> = Array.isArray(requiredRaw) ? requiredRaw.map(String) : [];
    const required = new Set(requiredList);

    if (schema['properties'] !== undefined && schema['properties'] !== null) {
      if (!isPlainObject(schema['properties'])) {
        throw new JsonSchemaException('The JSON Schema [properties] constraint must be a map of property schemas.');
      }

      for (const [key, definition] of Object.entries(schema['properties'])) {
        if (!isPlainObject(definition)) {
          throw new JsonSchemaException(
            `Unable to represent the schema for property [${key}]; boolean schemas are not supported.`
          );
        }

        const property = this.build(definition, refs);

        if (required.has(String(key))) {
          property.required();
        }

        // defineProperty keeps "__proto__" a real own property of the
        // fragment map instead of tripping the prototype setter
        Object.defineProperty(properties, key, {
          value: property,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }

    const type = new ObjectType(properties);

    if (requiredList.length > 0) {
      // Keeps required keys without declared properties alive through
      // round-trips (Laravel drops them here; the ticket forbids silent
      // keyword loss)...
      type.requireKeys(requiredList);
    }

    const additional = schema['additionalProperties'];

    if (additional === false) {
      type.withoutAdditionalProperties();
    } else if (additional !== undefined && additional !== null && additional !== true) {
      throw new JsonSchemaException(
        'The JSON Schema [additionalProperties] schema form is not supported; only the boolean false is.'
      );
    }

    return type;
  }

  /**
   * Build an array type from the given schema fragment.
   *
   * @throws JsonSchemaException
   */
  protected buildArray(schema: SchemaArray, refs: Array<string> = []): ArrayType {
    const type = new ArrayType();
    const items = schema['items'];
    const empty = Array.isArray(items) ? items.length === 0 : isPlainObject(items) && Object.keys(items).length === 0;

    if (items !== undefined && items !== null && !empty) {
      if (!isPlainObject(items)) {
        throw new JsonSchemaException('Tuple and boolean JSON Schema "items" are not supported.');
      }

      type.items(this.build(items, refs));
    }

    if (schema['minItems'] !== undefined) {
      type.min(this.toIntegerKeyword('minItems', schema['minItems']));
    }

    if (schema['maxItems'] !== undefined) {
      type.max(this.toIntegerKeyword('maxItems', schema['maxItems']));
    }

    if (schema['uniqueItems'] !== undefined) {
      if (typeof schema['uniqueItems'] !== 'boolean') {
        throw new JsonSchemaException('The JSON Schema [uniqueItems] constraint must be a boolean.');
      }

      type.unique(schema['uniqueItems']);
    }

    return type;
  }

  /**
   * Build a string type from the given schema fragment.
   *
   * @throws JsonSchemaException
   */
  protected buildString(schema: SchemaArray): StringType {
    const type = new StringType();

    if (schema['minLength'] !== undefined) {
      type.min(this.toIntegerKeyword('minLength', schema['minLength']));
    }

    if (schema['maxLength'] !== undefined) {
      type.max(this.toIntegerKeyword('maxLength', schema['maxLength']));
    }

    if (schema['pattern'] !== undefined) {
      const pattern = schema['pattern'];

      if (typeof pattern !== 'string') {
        throw new JsonSchemaException('The JSON Schema [pattern] constraint must be a string.');
      }

      try {
        new RegExp(pattern);
      } catch {
        throw new JsonSchemaException('The JSON Schema [pattern] constraint is not a valid regular expression.');
      }

      type.pattern(pattern);
    }

    if (schema['format'] !== undefined) {
      if (typeof schema['format'] !== 'string') {
        throw new JsonSchemaException('The JSON Schema [format] constraint must be a string.');
      }

      type.format(schema['format']);
    }

    return type;
  }

  /**
   * Build an integer type from the given schema fragment.
   */
  protected buildInteger(schema: SchemaArray): IntegerType {
    return this.applyNumericBounds(new IntegerType(), schema, (value) => this.toInteger(value));
  }

  /**
   * Build a number type from the given schema fragment.
   */
  protected buildNumber(schema: SchemaArray): NumberType {
    return this.applyNumericBounds(new NumberType(), schema);
  }

  /**
   * Apply the numeric bound keywords to the given integer or number type.
   *
   * @throws JsonSchemaException
   */
  protected applyNumericBounds<T extends IntegerType | NumberType>(
    type: T,
    schema: SchemaArray,
    cast?: (value: number) => number
  ): T {
    const keywords: Array<[string, 'min' | 'max' | 'exclusiveMin' | 'exclusiveMax' | 'multipleOf']> = [
      ['minimum', 'min'],
      ['maximum', 'max'],
      ['exclusiveMinimum', 'exclusiveMin'],
      ['exclusiveMaximum', 'exclusiveMax'],
      ['multipleOf', 'multipleOf'],
    ];

    for (const [keyword, method] of keywords) {
      if (schema[keyword] === undefined || schema[keyword] === null) {
        continue;
      }

      const value = this.toNumber(schema[keyword]);

      if (value === null) {
        throw new JsonSchemaException(`The JSON Schema [${keyword}] constraint must be a number.`);
      }

      (type[method] as (bound: number) => T)(cast ? cast(value) : value);
    }

    return type;
  }

  /**
   * Apply the keywords shared by every type to the given instance.
   *
   * @throws JsonSchemaException
   */
  protected applyCommon(type: Type, schema: SchemaArray): void {
    if (schema['title'] !== undefined) {
      type.title(this.toStringKeyword('title', schema['title']));
    }

    if (schema['description'] !== undefined) {
      type.description(this.toStringKeyword('description', schema['description']));
    }

    if (schema['enum'] !== undefined) {
      if (!Array.isArray(schema['enum'])) {
        throw new JsonSchemaException('The JSON Schema [enum] constraint must be a list of values.');
      }

      type.enum(schema['enum']);
    }

    if ('default' in schema) {
      if (schema['default'] === null || schema['default'] === undefined) {
        throw new JsonSchemaException('A null JSON Schema [default] is not supported.');
      }

      // The typed `default()` setters live per concrete type in Laravel, so
      // the deserializer assigns the validated keyword directly...
      type.assignDefault(schema['default']);
    }
  }

  /**
   * Resolve the base type name and whether the schema is nullable.
   *
   * @throws JsonSchemaException
   */
  protected resolveType(schema: SchemaArray): [string | Array<string>, boolean] {
    let type: unknown = schema['type'] ?? null;
    let nullable = false;

    if (Array.isArray(type)) {
      nullable = type.includes('null');

      const names = [...new Set(type.filter((value) => value !== 'null').map(String))];

      if (names.length > 1) {
        return [names, nullable];
      }

      type = names[0] ?? null;
    }

    if (type === null || type === undefined) {
      type = this.inferType(schema);
    }

    if (typeof type !== 'string') {
      throw new JsonSchemaException('Unable to determine the JSON Schema type for the given schema.');
    }

    return [type, nullable];
  }

  /**
   * Infer the type name when "type" is absent but the shape is unambiguous.
   */
  protected inferType(schema: SchemaArray): string | null {
    const has = (key: string) => schema[key] !== undefined && schema[key] !== null;

    if (has('properties') || has('additionalProperties') || has('required')) {
      return 'object';
    }

    if (has('items') || has('minItems') || has('maxItems') || has('uniqueItems')) {
      return 'array';
    }

    if (Array.isArray(schema['enum'])) {
      return this.inferEnumType(schema['enum'] as Array<unknown>);
    }

    if (has('minLength') || has('maxLength') || has('pattern') || has('format')) {
      return 'string';
    }

    if (has('minimum') || has('maximum') || has('multipleOf')) {
      return 'number';
    }

    return null;
  }

  /**
   * Infer the scalar type shared by a homogeneous enum of scalars.
   */
  protected inferEnumType(values: Array<unknown>): string | null {
    let resolved: string | null = null;

    for (const value of values) {
      const current =
        typeof value === 'boolean'
          ? 'boolean'
          : typeof value === 'number'
            ? Number.isInteger(value)
              ? 'integer'
              : 'number'
            : typeof value === 'string'
              ? 'string'
              : null;

      if (current === null) {
        return null;
      }

      if (resolved === null || resolved === current) {
        resolved = current;

        continue;
      }

      // A mix of integers and floats is still numeric; anything else is ambiguous...
      if ((resolved === 'integer' || resolved === 'number') && (current === 'integer' || current === 'number')) {
        resolved = 'number';

        continue;
      }

      return null;
    }

    return resolved;
  }

  /**
   * Ensure a multi-type union carries no type-specific constraint keywords.
   *
   * @throws JsonSchemaException
   */
  protected ensureUnionConstraintsAreSupported(schema: SchemaArray): void {
    const unsupported = Object.keys(schema).filter((key) => KEYWORD_OWNERS[key] !== undefined);

    if (unsupported.length > 0) {
      throw new JsonSchemaException(
        `Type-specific keywords [${unsupported.join(', ')}] are not supported on a multi-type JSON Schema union.`
      );
    }
  }

  /**
   * Collapse "anyOf" / "oneOf" null branches into a single effective schema.
   *
   * @throws JsonSchemaException
   */
  protected normalizeUnions(schema: SchemaArray, refs: Array<string> = []): [SchemaArray, boolean, Array<string>] {
    for (const key of ['anyOf', 'oneOf'] as const) {
      const branches = schema[key];

      if (branches === undefined || branches === null) {
        continue;
      }

      if (!Array.isArray(branches)) {
        throw new JsonSchemaException(`The JSON Schema [${key}] constraint must be a list of schemas.`);
      }

      let nullable = false;
      const entries: Array<[SchemaArray, Array<string>]> = [];

      for (const branch of branches) {
        if (!isPlainObject(branch)) {
          continue;
        }

        const [resolved, branchRefs] = this.resolveRef(branch, refs);

        if (this.isNullBranch(resolved)) {
          nullable = true;
        } else {
          entries.push([resolved, branchRefs]);
        }
      }

      if (!nullable || entries.length !== 1) {
        throw new JsonSchemaException(`Only a nullable "${key}" (a single schema plus a "null" branch) is supported.`);
      }

      const [branch, branchRefs] = entries[0];
      const siblings: SchemaArray = { ...schema };

      delete siblings[key];

      for (const [siblingKey, value] of Object.entries(siblings)) {
        if (siblingKey in branch && !deepStrictEqual(branch[siblingKey], value)) {
          throw new JsonSchemaException(`Conflicting [${siblingKey}] between a "${key}" branch and its sibling keys.`);
        }
      }

      return [{ ...siblings, ...branch }, true, branchRefs];
    }

    return [schema, false, refs];
  }

  /**
   * Determine if the given schema branch describes only the "null" type.
   */
  protected isNullBranch(branch: SchemaArray): boolean {
    const type = branch['type'];

    return type === 'null' || (Array.isArray(type) && type.length === 1 && type[0] === 'null');
  }

  /**
   * Resolve a local "$ref" against the root schema, merging sibling keys.
   *
   * @throws JsonSchemaException
   */
  protected resolveRef(schema: SchemaArray, refs: Array<string> = []): [SchemaArray, Array<string>] {
    const ref = schema['$ref'];

    if (typeof ref !== 'string') {
      return [schema, refs];
    }

    if (refs.includes(ref)) {
      throw new JsonSchemaException(`Circular JSON Schema $ref [${ref}] detected.`);
    }

    if (refs.length >= Deserializer.MAX_REF_DEPTH) {
      throw new JsonSchemaException(`The JSON Schema nests "$ref" beyond [${Deserializer.MAX_REF_DEPTH}] levels.`);
    }

    const nextRefs = [...refs, ref];
    const resolved = this.lookupRef(ref);
    const siblings: SchemaArray = { ...schema };

    delete siblings['$ref'];

    return this.resolveRef({ ...resolved, ...siblings }, nextRefs);
  }

  /**
   * Look up a local JSON pointer reference within the root schema.
   *
   * @throws JsonSchemaException
   */
  protected lookupRef(ref: string): SchemaArray {
    if (this.refCache[ref] !== undefined) {
      return this.refCache[ref];
    }

    if (ref === '#') {
      this.refCache[ref] = this.root;

      return this.root;
    }

    if (!ref.startsWith('#/')) {
      throw new JsonSchemaException(`Unable to resolve non-local JSON Schema $ref [${ref}].`);
    }

    let target: unknown = this.root;

    for (const segment of ref.slice(2).split('/')) {
      const key = decodeURIComponent(segment).replace(/~1/g, '/').replace(/~0/g, '~');

      if (!isPlainObject(target) && !Array.isArray(target)) {
        throw new JsonSchemaException(`Unable to resolve JSON Schema $ref [${ref}].`);
      }

      if (!(key in (target as SchemaArray))) {
        throw new JsonSchemaException(`Unable to resolve JSON Schema $ref [${ref}].`);
      }

      target = (target as SchemaArray)[key];
    }

    if (!isPlainObject(target)) {
      throw new JsonSchemaException(`The JSON Schema $ref [${ref}] does not point to a schema.`);
    }

    this.refCache[ref] = target;

    return target;
  }

  /**
   * Normalize the given value to a number, or null when not numeric.
   */
  protected toNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value);
    }

    return null;
  }

  /**
   * Cast the given number to an integer, rejecting non-integer values.
   *
   * @throws JsonSchemaException
   */
  protected toInteger(value: number): number {
    if (!Number.isInteger(value)) {
      throw new JsonSchemaException(`The JSON Schema integer constraint [${value}] must be an integer.`);
    }

    return value;
  }

  /**
   * Read an integer-valued keyword (lengths and item counts), rejecting
   * anything the (int) cast in Laravel would silently mangle.
   *
   * @throws JsonSchemaException
   */
  protected toIntegerKeyword(keyword: string, value: unknown): number {
    const number = this.toNumber(value);

    if (number === null) {
      throw new JsonSchemaException(`The JSON Schema [${keyword}] constraint must be a number.`);
    }

    if (!Number.isInteger(number)) {
      throw new JsonSchemaException(`The JSON Schema [${keyword}] constraint must be an integer.`);
    }

    return number;
  }

  /**
   * Read a string-valued keyword.
   *
   * @throws JsonSchemaException
   */
  protected toStringKeyword(keyword: string, value: unknown): string {
    if (typeof value !== 'string') {
      throw new JsonSchemaException(`The JSON Schema [${keyword}] constraint must be a string.`);
    }

    return value;
  }

  /**
   * Reject keywords the fragment's supported set does not cover, pointing
   * at the owning type or the nullable form when the offender is a known
   * keyword used in the wrong place.
   *
   * @throws JsonSchemaException
   */
  protected assertSupportedKeywords(schema: SchemaArray, allowed: Set<string>): void {
    for (const key of Object.keys(schema)) {
      if (allowed.has(key) || IGNORED_KEYWORDS.includes(key)) {
        continue;
      }

      if (key === 'nullable') {
        throw new JsonSchemaException(
          'The JSON Schema [nullable] keyword is not supported; express nullability via type: ["...", "null"] or an anyOf branch of {"type": "null"}.'
        );
      }

      if (KEYWORD_OWNERS[key] !== undefined) {
        throw new JsonSchemaException(
          `The JSON Schema keyword [${key}] is not supported for this schema (it belongs to type [${KEYWORD_OWNERS[key]}]).`
        );
      }

      throw new JsonSchemaException(`Unsupported JSON Schema keyword [${key}].`);
    }
  }
}
