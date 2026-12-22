import { describe, expect, it } from 'vitest';
import {
  AnyOfType,
  ArrayType,
  BooleanType,
  IntegerType,
  JsonSchema,
  JsonSchemaException,
  NumberType,
  ObjectType,
  StringType,
  UnionType,
} from '@/JsonSchema';

describe('JsonSchema type modeling', () => {
  describe('factory', () => {
    it('mints one instance per fluent type', () => {
      expect(JsonSchema.object()).toBeInstanceOf(ObjectType);
      expect(JsonSchema.array()).toBeInstanceOf(ArrayType);
      expect(JsonSchema.string()).toBeInstanceOf(StringType);
      expect(JsonSchema.integer()).toBeInstanceOf(IntegerType);
      expect(JsonSchema.number()).toBeInstanceOf(NumberType);
      expect(JsonSchema.boolean()).toBeInstanceOf(BooleanType);
      expect(JsonSchema.union(['string', 'integer'])).toBeInstanceOf(UnionType);
      expect(JsonSchema.anyOf([JsonSchema.string()])).toBeInstanceOf(AnyOfType);
    });

    it('accepts an inline properties map', () => {
      const type = JsonSchema.object({ name: JsonSchema.string() });
      expect(Object.keys(type.getProperties())).toEqual(['name']);
    });

    it('accepts a closure receiving the factory (recursive definitions)', () => {
      const type = JsonSchema.object((s) => ({
        value: s.string(),
        child: s.object({ nested: s.integer() }),
      }));

      expect(type.getProperties()['value']).toBeInstanceOf(StringType);
      expect(type.getProperties()['child']).toBeInstanceOf(ObjectType);
    });

    it('accepts a closure for anyOf branches', () => {
      const type = JsonSchema.anyOf((s) => [s.string(), s.integer()]);
      expect(type.getSchemas()).toHaveLength(2);
    });
  });

  describe('flags', () => {
    it('marks a type required and nullable', () => {
      const type = JsonSchema.string().required().nullable();
      const attrs = type.attributes();
      expect(attrs.required).toBe(true);
      expect(attrs.nullable).toBe(true);
    });

    it('clears the flags when set to false', () => {
      const type = JsonSchema.string().required().nullable();
      type.required(false).nullable(false);
      const attrs = type.attributes();
      expect(attrs.required).toBeNull();
      expect(attrs.nullable).toBeNull();
    });
  });

  describe('StringType', () => {
    it('records length, pattern, format and default keywords', () => {
      const type = JsonSchema.string().min(2).max(10).pattern('^[a-z]+$').format('email').default('a@b.io');
      expect(type.attributes()).toMatchObject({
        minLength: 2,
        maxLength: 10,
        pattern: '^[a-z]+$',
        format: 'email',
        default: 'a@b.io',
      });
    });

    it('rejects non-integer bounds', () => {
      expect(() => JsonSchema.string().min(1.5)).toThrowError(/minLength/);
      expect(() => JsonSchema.string().max(-0.5)).toThrowError(/maxLength/);
    });

    it('rejects non-string pattern, format and default', () => {
      expect(() => JsonSchema.string().pattern(5 as unknown as string)).toThrow(JsonSchemaException);
      expect(() => JsonSchema.string().format(5 as unknown as string)).toThrow(JsonSchemaException);
      expect(() => JsonSchema.string().default(1 as unknown as string)).toThrow(JsonSchemaException);
    });
  });

  describe('IntegerType / NumberType', () => {
    it('records inclusive and exclusive bounds plus multipleOf', () => {
      const integer = JsonSchema.integer().min(1).max(10).exclusiveMin(1).exclusiveMax(10).multipleOf(2).default(4);
      expect(integer.attributes()).toMatchObject({
        minimum: 1,
        maximum: 10,
        exclusiveMinimum: 1,
        exclusiveMaximum: 10,
        multipleOf: 2,
        default: 4,
      });

      const number = JsonSchema.number().min(0.5).max(9.5).exclusiveMin(0.5).multipleOf(0.25);
      expect(number.attributes()).toMatchObject({
        minimum: 0.5,
        maximum: 9.5,
        exclusiveMinimum: 0.5,
        multipleOf: 0.25,
      });
    });

    it('rejects fractional bounds on integers', () => {
      expect(() => JsonSchema.integer().min(1.5)).toThrowError(/minimum/);
      expect(() => JsonSchema.integer().multipleOf(0.5)).toThrowError(/multipleOf/);
    });

    it('rejects non-numbers on number types', () => {
      expect(() => JsonSchema.number().max('x' as unknown as number)).toThrowError(/maximum/);
    });
  });

  describe('BooleanType', () => {
    it('records the default', () => {
      expect(JsonSchema.boolean().default(true).attributes()).toMatchObject({ default: true });
      expect(() => JsonSchema.boolean().default('yes' as unknown as boolean)).toThrow(JsonSchemaException);
    });
  });

  describe('ArrayType', () => {
    it('records item schema, bounds and uniqueness', () => {
      const type = JsonSchema.array().items(JsonSchema.string()).min(1).max(5).unique().default(['a']);
      expect(type.attributes()).toMatchObject({ minItems: 1, maxItems: 5, uniqueItems: true, default: ['a'] });
      expect(type.attributes()['items']).toBeInstanceOf(StringType);
    });

    it('clears uniqueItems when set to false', () => {
      expect(JsonSchema.array().unique(false).attributes().uniqueItems).toBeNull();
    });

    it('rejects non-type items and non-list defaults', () => {
      expect(() => JsonSchema.array().items({} as never)).toThrowError(/items/);
      expect(() => JsonSchema.array().default({} as never)).toThrow(JsonSchemaException);
    });
  });

  describe('ObjectType', () => {
    it('merges properties and copies them out', () => {
      const type = JsonSchema.object({ a: JsonSchema.string() });
      type.properties({ b: JsonSchema.integer() });

      const props = type.getProperties();
      expect(Object.keys(props)).toEqual(['a', 'b']);

      props['c'] = JsonSchema.boolean();
      expect(type.getProperties()['c']).toBeUndefined();
    });

    it('disallows additional properties and declares required keys', () => {
      const type = JsonSchema.object({ a: JsonSchema.string() }).withoutAdditionalProperties().requireKeys(['a', 'b']);
      const attrs = type.attributes();
      expect(attrs.additionalProperties).toBe(false);
      expect(attrs.requiredKeys).toEqual(['a', 'b']);
    });

    it('rejects non-type property values', () => {
      expect(() => JsonSchema.object({ a: 'string' as unknown as StringType })).toThrowError(/property \[a\]/);
    });
  });

  describe('UnionType', () => {
    it('keeps supported names only once', () => {
      const union = JsonSchema.union(['string', 'integer', 'string']);
      expect(union.getTypes()).toEqual(['string', 'integer']);
    });

    it('collapses a null member into nullable', () => {
      const union = JsonSchema.union(['string', 'null']);
      expect(union.getTypes()).toEqual(['string']);
      expect(union.attributes().nullable).toBe(true);
    });

    it('rejects unsupported member types and empty unions', () => {
      expect(() => JsonSchema.union(['file'])).toThrowError(/Unsupported JSON Schema type \[file\]/);
      expect(() => JsonSchema.union(['null'])).toThrowError(/at least one type/);
      expect(() => JsonSchema.union([])).toThrowError(/at least one type/);
    });
  });

  describe('AnyOfType', () => {
    it('normalizes its schema list', () => {
      const anyOf = JsonSchema.anyOf([JsonSchema.string(), JsonSchema.integer()]);
      expect(anyOf.getSchemas()).toHaveLength(2);
      expect(anyOf.schemaType()).toBeNull();
    });

    it('rejects non-type branches', () => {
      expect(() => JsonSchema.anyOf([1 as unknown as StringType])).toThrowError(/anyOf schema \[0\]/);
    });
  });

  describe('metadata and enums', () => {
    it('sets title, description and default on every type', () => {
      const type = JsonSchema.integer().title('Age').description('Years since birth');
      expect(type.attributes()).toMatchObject({ title: 'Age', description: 'Years since birth' });
    });

    it('accepts an array of enum values preserving order', () => {
      const type = JsonSchema.string().enum(['b', 'a', 'b']);
      expect(type.attributes()['enum']).toEqual(['b', 'a', 'b']);
    });

    it('accepts a TypeScript enum object', () => {
      enum Status {
        Active = 'active',
        Archived = 'archived',
      }

      expect(JsonSchema.string().enum(Status).attributes()['enum']).toEqual(['active', 'archived']);
    });

    it('drops numeric-enum reverse mappings', () => {
      enum Level {
        Low,
        High,
      }

      expect(JsonSchema.integer().enum(Level).attributes()['enum']).toEqual([0, 1]);
    });

    it('rejects enum inputs that are neither arrays nor objects', () => {
      expect(() => JsonSchema.string().enum('a' as unknown as string[])).toThrow(JsonSchemaException);
    });
  });

  describe('string form', () => {
    it('stringifies to the schema JSON', () => {
      const type = JsonSchema.string().required();
      expect(type.toString()).toBe(JSON.stringify({ type: 'string' }, null, 2));
      expect(`${type}`).toBe(type.toString());
      expect(JSON.stringify(type)).toBe(JSON.stringify({ type: 'string' }));
    });
  });
});
