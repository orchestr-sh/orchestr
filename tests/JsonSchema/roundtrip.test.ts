import { describe, expect, it } from 'vitest';
import { JsonSchema, ObjectType, type SchemaArray } from '@/JsonSchema';

/**
 * Every supported construct of the Laravel JSON Schema subset; each entry
 * must survive fromArray -> type -> serialize and be stable across a
 * second pass (the serializer output deserializes to an equivalent type).
 */
const CONSTRUCTS: Array<[string, SchemaArray]> = [
  ['string', { type: 'string' }],
  ['string constraints', { type: 'string', minLength: 2, maxLength: 10, pattern: '^a+$', format: 'email' }],
  ['string default', { type: 'string', default: 'x' }],
  ['integer bounds', { type: 'integer', minimum: 1, maximum: 10, multipleOf: 2, default: 4 }],
  ['integer exclusive bounds', { type: 'integer', exclusiveMinimum: 1, exclusiveMaximum: 10 }],
  ['number bounds', { type: 'number', minimum: 0.5, maximum: 9.5, multipleOf: 0.25 }],
  ['boolean', { type: 'boolean', default: false }],
  ['nullable scalar', { type: ['string', 'null'] }],
  ['union', { type: ['string', 'integer'] }],
  ['union nullable', { type: ['string', 'integer', 'null'] }],
  ['enum', { type: 'string', enum: ['a', 'b'] }],
  ['enum inferred', { enum: [1, 2] }],
  ['complex enum', { type: 'object', properties: { a: { type: 'string' } }, enum: [{ a: 'b' }] }],
  ['array of strings', { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5, uniqueItems: true }],
  [
    'array of objects',
    { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } },
  ],
  [
    'object',
    { type: 'object', properties: { a: { type: 'string' }, b: { type: 'integer', minimum: 3 } }, required: ['a'] },
  ],
  [
    'strict object',
    { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false, required: ['a'] },
  ],
  ['object without properties', { type: 'object', additionalProperties: false }],
  ['required key without property', { type: 'object', properties: {}, required: ['meta'] }],
  ['anyOf', { anyOf: [{ type: 'string' }, { type: 'integer' }] }],
  ['anyOf nullable', { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] }],
  ['common metadata', { type: 'string', title: 'T', description: 'D' }],
  ['local $ref', { $defs: { s: { type: 'string' } }, $ref: '#/$defs/s' }],
  [
    '$ref with siblings',
    { $defs: { s: { type: 'string', minLength: 2 } }, $ref: '#/$defs/s', description: 'overridden', minLength: 7 },
  ],
  [
    'finite sibling pointer',
    {
      type: 'object',
      properties: { name: { type: 'string' }, alias: { anyOf: [{ $ref: '#/properties/name' }, { type: 'null' }] } },
    },
  ],
  [
    'property literally named __proto__',
    { type: 'object', properties: { ['__proto__']: { type: 'string' } }, required: ['__proto__'] },
  ],
];

describe('JsonSchema round trips', () => {
  for (const [label, schema] of CONSTRUCTS) {
    it(`reserializes ${label} to an equivalent schema`, () => {
      const type = JsonSchema.fromArray(schema);
      const serialized = type.toArray();
      const retyped = JsonSchema.fromArray(serialized);
      const reserialized = retyped.toArray();

      expect(reserialized).toEqual(serialized);
      expect(retyped.constructor).toBe(type.constructor);
    });
  }

  it('keeps the deserialized shape for fluent types too', () => {
    const fluent = JsonSchema.object({
      name: JsonSchema.string().required(),
      age: JsonSchema.integer().min(18).nullable(),
      tags: JsonSchema.array()
        .items(JsonSchema.string().enum(['a', 'b']))
        .unique(),
      either: JsonSchema.anyOf([JsonSchema.string(), JsonSchema.boolean()]),
    });

    const arrayForm = fluent.toArray();
    expect(JsonSchema.fromArray(arrayForm).toArray()).toEqual(arrayForm);
  });

  it('accepts the documented subset through fromArray without loss', () => {
    const schema: SchemaArray = {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[A-Z].*$' },
        published: { type: 'boolean', default: false },
        views: { type: 'integer', minimum: 0, exclusiveMaximum: 1000000 },
        rating: { type: 'number', multipleOf: 0.5 },
        slug: { type: ['string', 'null'], format: 'uri' },
        status: { type: 'string', enum: ['draft', 'live'] },
        author: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
          additionalProperties: false,
        },
        keywords: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
      },
      required: ['title', 'author'],
      additionalProperties: false,
    };

    const type = JsonSchema.fromArray(schema);
    expect(JsonSchema.fromArray(type.toArray()).toArray()).toEqual(type.toArray());
    expect(Object.keys((type as ObjectType).getProperties())).toEqual(Object.keys(schema['properties'] as object));
  });
});
