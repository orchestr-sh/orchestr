import { describe, expect, it } from 'vitest';
import {
  AnyOfType,
  ArrayType,
  BooleanType,
  IntegerType,
  JsonSchema,
  NumberType,
  ObjectType,
  StringType,
  UnionType,
} from '@/JsonSchema';

describe('JsonSchema.fromArray', () => {
  describe('supported subset', () => {
    it('builds string schemas with their keywords', () => {
      const type = JsonSchema.fromArray({ type: 'string', minLength: 2, maxLength: 8, pattern: '^a+', format: 'uuid' });
      expect(type).toBeInstanceOf(StringType);
      expect(type.attributes()).toMatchObject({ minLength: 2, maxLength: 8, pattern: '^a+', format: 'uuid' });
    });

    it('builds integer and number schemas, accepting numeric strings', () => {
      const integer = JsonSchema.fromArray({ type: 'integer', minimum: 1, maximum: '10', multipleOf: 2 });
      expect(integer).toBeInstanceOf(IntegerType);
      expect(integer.attributes()).toMatchObject({ minimum: 1, maximum: 10, multipleOf: 2 });

      const number = JsonSchema.fromArray({ type: 'number', minimum: 0.5, exclusiveMaximum: 9.5 });
      expect(number).toBeInstanceOf(NumberType);
      expect(number.attributes()).toMatchObject({ minimum: 0.5, exclusiveMaximum: 9.5 });
    });

    it('builds boolean schemas', () => {
      expect(JsonSchema.fromArray({ type: 'boolean' })).toBeInstanceOf(BooleanType);
    });

    it('builds array schemas including nested items', () => {
      const type = JsonSchema.fromArray({
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
        minItems: 1,
        maxItems: 3,
        uniqueItems: true,
      });

      expect(type).toBeInstanceOf(ArrayType);

      const items = type.attributes()['items'] as ObjectType;
      expect(items).toBeInstanceOf(ObjectType);
      expect(items.getProperties()['id'].attributes().required).toBe(true);
      expect(type.attributes()).toMatchObject({ minItems: 1, maxItems: 3, uniqueItems: true });
    });

    it('builds object schemas with properties, required keys and additionalProperties', () => {
      const type = JsonSchema.fromArray({
        type: 'object',
        properties: { name: { type: 'string' }, age: { type: ['integer', 'null'] } },
        required: ['name'],
        additionalProperties: false,
      }) as ObjectType;

      expect(type).toBeInstanceOf(ObjectType);
      expect(type.getProperties()['name'].attributes().required).toBe(true);
      expect(type.getProperties()['age'].attributes().nullable).toBe(true);
      expect(type.attributes().additionalProperties).toBe(false);
    });

    it('keeps required keys without declared properties (no silent keyword loss)', () => {
      const type = JsonSchema.fromArray({ type: 'object', properties: {}, required: ['meta'] }) as ObjectType;
      expect(type.attributes().requiredKeys).toEqual(['meta']);
      expect(type.toArray()).toMatchObject({ type: 'object', required: ['meta'] });
    });

    it('builds multi-type unions', () => {
      const type = JsonSchema.fromArray({ type: ['string', 'integer'] });
      expect(type).toBeInstanceOf(UnionType);
      expect((type as UnionType).getTypes()).toEqual(['string', 'integer']);
    });

    it('builds anyOf compositions and treats a null branch as nullable', () => {
      const type = JsonSchema.fromArray({ anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] });
      expect(type).toBeInstanceOf(AnyOfType);
      expect((type as AnyOfType).getSchemas()).toHaveLength(2);
      expect(type.attributes().nullable).toBe(true);
    });

    it('collapses the nullable anyOf single-branch form into the plain type', () => {
      const type = JsonSchema.fromArray({ anyOf: [{ type: 'string', minLength: 2 }, { type: 'null' }] });
      expect(type).toBeInstanceOf(StringType);
      expect(type.attributes()).toMatchObject({ minLength: 2, nullable: true });
    });

    it('collapses the nullable oneOf single-branch form and merges sibling keys', () => {
      const type = JsonSchema.fromArray({ title: 'X', oneOf: [{ type: 'string' }, { type: 'null' }] });
      expect(type).toBeInstanceOf(StringType);
      expect(type.attributes()).toMatchObject({ title: 'X', nullable: true });
    });

    it('rejects oneOf with more than one concrete branch', () => {
      expect(() => JsonSchema.fromArray({ oneOf: [{ type: 'string' }, { type: 'integer' }] })).toThrowError(
        /Only a nullable "oneOf"/
      );
    });

    it('applies common keywords: title, description, enum and default', () => {
      const type = JsonSchema.fromArray({
        type: 'string',
        title: 'Status',
        description: 'Current state',
        enum: ['a', 'b'],
        default: 'a',
      });
      expect(type.attributes()).toMatchObject({
        title: 'Status',
        description: 'Current state',
        enum: ['a', 'b'],
        default: 'a',
      });
    });
  });

  describe('type inference', () => {
    it('infers object, array, string and number from their keywords', () => {
      expect(JsonSchema.fromArray({ properties: { a: { type: 'string' } } })).toBeInstanceOf(ObjectType);
      expect(JsonSchema.fromArray({ items: { type: 'string' } })).toBeInstanceOf(ArrayType);
      expect(JsonSchema.fromArray({ minLength: 2 })).toBeInstanceOf(StringType);
      expect(JsonSchema.fromArray({ minimum: 1 })).toBeInstanceOf(NumberType);
    });

    it('infers the scalar type of a homogeneous enum', () => {
      expect(JsonSchema.fromArray({ enum: ['a', 'b'] })).toBeInstanceOf(StringType);
      expect(JsonSchema.fromArray({ enum: [1, 2] })).toBeInstanceOf(IntegerType);
      expect(JsonSchema.fromArray({ enum: [1, 2.5] })).toBeInstanceOf(NumberType);
    });

    it('refuses to guess when the shape is ambiguous', () => {
      expect(() => JsonSchema.fromArray({ enum: ['a', 1] })).toThrowError(/Unable to determine/);
      expect(() => JsonSchema.fromArray({ title: 'no shape' })).toThrowError(/Unable to determine/);
    });
  });

  describe('union constraints', () => {
    it('rejects type-specific keywords on a multi-type union', () => {
      expect(() => JsonSchema.fromArray({ type: ['string', 'integer'], minLength: 3 })).toThrowError(
        /Type-specific keywords \[minLength\] are not supported on a multi-type JSON Schema union/
      );
    });
  });

  describe('$ref resolution', () => {
    it('resolves local pointers and merges sibling keys', () => {
      const type = JsonSchema.fromArray({
        type: 'object',
        $defs: { named: { type: 'string', minLength: 2 } },
        properties: {
          label: { $ref: '#/$defs/named', description: 'Label', minLength: 5 },
        },
      }) as ObjectType;

      const label = type.getProperties()['label'] as StringType;
      expect(label).toBeInstanceOf(StringType);
      expect(label.attributes()).toMatchObject({ minLength: 5, description: 'Label' });
    });

    it('resolves root-relative pointers to declared properties', () => {
      const type = JsonSchema.fromArray({
        type: 'object',
        properties: {
          name: { type: 'string' },
          alias: { anyOf: [{ $ref: '#/properties/name' }, { type: 'null' }] },
        },
      }) as ObjectType;

      const alias = type.getProperties()['alias'];
      expect(alias).toBeInstanceOf(StringType);
      expect(alias.attributes().nullable).toBe(true);
    });

    it('rejects self-referencing root pointers with a bounded error', () => {
      expect(() =>
        JsonSchema.fromArray({ type: 'object', properties: { child: { anyOf: [{ $ref: '#' }, { type: 'null' }] } } })
      ).toThrowError(/Circular JSON Schema \$ref \[#\] detected/);
    });

    it('rejects circular references with a bounded error', () => {
      expect(() =>
        JsonSchema.fromArray({
          $defs: { node: { type: 'object', properties: { next: { $ref: '#/$defs/node' } } } },
          $ref: '#/$defs/node',
        })
      ).toThrowError(/Circular JSON Schema \$ref \[#\/\$defs\/node\] detected/);
    });

    it('rejects mutually circular references', () => {
      expect(() =>
        JsonSchema.fromArray({
          $defs: { a: { $ref: '#/$defs/b' }, b: { $ref: '#/$defs/a' } },
          $ref: '#/$defs/a',
        })
      ).toThrowError(/Circular JSON Schema \$ref/);
    });

    it('bounds long $ref chains', () => {
      const defs: Record<string, unknown> = {};

      for (let i = 0; i < 80; i++) {
        defs[`d${i}`] = { $ref: `#/$defs/d${i + 1}` };
      }

      defs['d80'] = { type: 'string' };

      expect(() => JsonSchema.fromArray({ $defs: defs, $ref: '#/$defs/d0' })).toThrowError(
        /nests "\$ref" beyond \[64\] levels/
      );
    });

    it('rejects non-local pointers and missing targets', () => {
      expect(() => JsonSchema.fromArray({ $ref: 'https://example.com/schema.json' })).toThrowError(/non-local/);
      expect(() => JsonSchema.fromArray({ $ref: '#/missing' })).toThrowError(/Unable to resolve JSON Schema \$ref/);
      expect(() => JsonSchema.fromArray({ $defs: { x: 'nope' }, $ref: '#/$defs/x' })).toThrowError(
        /does not point to a schema/
      );
    });
  });

  describe('malformed and unsupported schemas', () => {
    it('rejects unsupported primitive types', () => {
      expect(() => JsonSchema.fromArray({ type: 'file' })).toThrowError(/Unsupported JSON Schema type \[file\]/);
      expect(() => JsonSchema.fromArray({ type: 'null' })).toThrowError(/Unsupported JSON Schema type \[null\]/);
    });

    it('rejects unsupported composition keywords instead of dropping them', () => {
      expect(() => JsonSchema.fromArray({ type: 'object', allOf: [] })).toThrowError(
        /Unsupported JSON Schema keyword \[allOf\]/
      );
      expect(() => JsonSchema.fromArray({ type: 'string', const: 'x' })).toThrowError(
        /Unsupported JSON Schema keyword \[const\]/
      );
    });

    it('explains the nullable keyword is not part of the subset', () => {
      expect(() => JsonSchema.fromArray({ type: 'string', nullable: true })).toThrowError(
        /\[nullable\] keyword is not supported/
      );
    });

    it('rejects keywords belonging to another type', () => {
      expect(() => JsonSchema.fromArray({ type: 'string', items: { type: 'string' } })).toThrowError(
        /\[items\] is not supported for this schema \(it belongs to type \[array\]\)/
      );
      expect(() => JsonSchema.fromArray({ type: 'number', minLength: 2 })).toThrowError(/\[minLength\]/);
    });

    it('rejects a type keyword next to an anyOf composition', () => {
      expect(() =>
        JsonSchema.fromArray({ type: 'string', anyOf: [{ type: 'string' }, { type: 'integer' }] })
      ).toThrowError(/Unsupported JSON Schema keyword \[type\]/);
    });

    it('rejects boolean property schemas', () => {
      expect(() => JsonSchema.fromArray({ type: 'object', properties: { a: true } })).toThrowError(
        /Unable to represent the schema for property \[a\]/
      );
    });

    it('rejects tuple and boolean items', () => {
      expect(() => JsonSchema.fromArray({ type: 'array', items: [{ type: 'string' }] })).toThrowError(
        /Tuple and boolean JSON Schema "items" are not supported/
      );
      expect(() => JsonSchema.fromArray({ type: 'array', items: false })).toThrowError(
        /Tuple and boolean JSON Schema "items" are not supported/
      );
    });

    it('skips an empty items schema like Laravel does', () => {
      expect(() => JsonSchema.fromArray({ type: 'array', items: {} })).not.toThrow();
      expect(() => JsonSchema.fromArray({ type: 'array', items: [] })).not.toThrow();
    });

    it('rejects the additionalProperties schema form', () => {
      expect(() => JsonSchema.fromArray({ type: 'object', additionalProperties: { type: 'string' } })).toThrowError(
        /\[additionalProperties\] schema form is not supported/
      );
    });

    it('rejects malformed constraint values', () => {
      expect(() => JsonSchema.fromArray({ type: 'string', minLength: 'x' })).toThrowError(/\[minLength\]/);
      expect(() => JsonSchema.fromArray({ type: 'string', minLength: 1.5 })).toThrowError(/\[minLength\]/);
      expect(() => JsonSchema.fromArray({ type: 'array', minItems: 1.5 })).toThrowError(/\[minItems\]/);
      expect(() => JsonSchema.fromArray({ type: 'array', uniqueItems: 'yes' })).toThrowError(/\[uniqueItems\]/);
      expect(() => JsonSchema.fromArray({ type: 'number', maximum: 'big' })).toThrowError(/\[maximum\]/);
      expect(() => JsonSchema.fromArray({ type: 'integer', minimum: 1.5 })).toThrowError(
        /integer constraint \[1\.5\] must be an integer/
      );
      expect(() => JsonSchema.fromArray({ type: 'string', pattern: '(unclosed' })).toThrowError(
        /valid regular expression/
      );
      expect(() => JsonSchema.fromArray({ type: 'string', enum: 'a' })).toThrowError(/\[enum\]/);
      expect(() => JsonSchema.fromArray({ type: 'object', required: 'name' })).toThrowError(/\[required\]/);
      expect(() => JsonSchema.fromArray({ type: 'object', properties: 'name' })).toThrowError(/\[properties\]/);
    });

    it('rejects a null default', () => {
      expect(() => JsonSchema.fromArray({ type: 'string', default: null })).toThrowError(
        /A null JSON Schema \[default\] is not supported/
      );
    });
  });

  describe('size limits', () => {
    it('refuses schemas expanding beyond MAX_NODES fragments', () => {
      const properties: Record<string, unknown> = {};

      for (let i = 0; i <= JsonSchema.MAX_NODES; i++) {
        properties[`p${i}`] = { type: 'string' };
      }

      expect(() => JsonSchema.fromArray({ type: 'object', properties })).toThrowError(
        /too large to deserialize; it expands beyond \[20000\] fragments/
      );
    });
  });
});
