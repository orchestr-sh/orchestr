import { describe, expect, it } from 'vitest';
import { JsonSchema, JsonSchemaException, type StringType } from '@/JsonSchema';

describe('JsonSchema serializer', () => {
  it('emits the type keyword and drops unset ones', () => {
    expect(JsonSchema.string().toArray()).toEqual({ type: 'string' });
    expect(JsonSchema.boolean().toArray()).toEqual({ type: 'boolean' });
    expect(JsonSchema.object().toArray()).toEqual({ type: 'object' });
    expect(JsonSchema.array().toArray()).toEqual({ type: 'array' });
  });

  it('omits required/nullable flags themselves and carries metadata', () => {
    const type = JsonSchema.string().required().nullable().title('S').description('D');
    expect(type.toArray()).toEqual({ type: ['string', 'null'], title: 'S', description: 'D' });
  });

  it('keeps falsy keyword values (0, "", false)', () => {
    const type = JsonSchema.string().min(0).max(0).default('').enum([0, false, '']);
    expect(type.toArray()).toEqual({ type: 'string', minLength: 0, maxLength: 0, default: '', enum: [0, false, ''] });
  });

  it('derives the required list from property flags in declaration order', () => {
    const type = JsonSchema.object({
      b: JsonSchema.string().required(),
      a: JsonSchema.integer(),
      c: JsonSchema.boolean().required(),
    });

    expect(type.toArray().required).toEqual(['b', 'c']);
  });

  it('merges explicitly required keys without properties', () => {
    const type = JsonSchema.object({ a: JsonSchema.string().required() }).requireKeys(['a', 'z']);
    expect(type.toArray().required).toEqual(['a', 'z']);
  });

  it('drops empty property maps like Laravel does', () => {
    const type = JsonSchema.object().withoutAdditionalProperties();
    expect(type.toArray()).toEqual({ type: 'object', additionalProperties: false });
  });

  it('serializes nested item schemas', () => {
    const type = JsonSchema.array().items(JsonSchema.object({ id: JsonSchema.integer().required() }));
    expect(type.toArray()).toEqual({
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    });
  });

  it('expresses unions and nullability through the type keyword', () => {
    expect(JsonSchema.union(['string', 'integer']).toArray()).toEqual({ type: ['string', 'integer'] });
    expect(JsonSchema.union(['string', 'integer', 'null']).toArray()).toEqual({ type: ['string', 'integer', 'null'] });
  });

  it('serializes anyOf compositions with a trailing null branch when nullable', () => {
    const plain = JsonSchema.anyOf([JsonSchema.string(), JsonSchema.integer()]);
    expect(plain.toArray()).toEqual({ anyOf: [{ type: 'string' }, { type: 'integer' }] });

    const nullable = JsonSchema.anyOf([JsonSchema.string()]).nullable();
    expect(nullable.toArray()).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
  });

  it('keeps required property flags out of the child fragments', () => {
    const type = JsonSchema.object({ a: JsonSchema.string().required() });
    const props = type.toArray().properties as Record<string, Record<string, unknown>>;
    expect(props.a).toEqual({ type: 'string' });
  });

  it('guards circular type references instead of overflowing the stack', () => {
    const array = JsonSchema.array();
    array.items(array);

    expect(() => array.toArray()).toThrowError(/circular type reference/);

    const object = JsonSchema.object({});
    object.properties({ self: object });

    expect(() => object.toArray()).toThrowError(/circular type reference/);
  });

  it('bounds oversized types by the fragment budget', () => {
    const properties: Record<string, StringType> = {};

    for (let i = 0; i <= JsonSchema.MAX_NODES; i++) {
      properties[`p${i}`] = JsonSchema.string();
    }

    expect(() => JsonSchema.object(properties).toArray()).toThrowError(JsonSchemaException);
    expect(() => JsonSchema.object(properties).toArray()).toThrowError(/too large to serialize/);
  });
});
