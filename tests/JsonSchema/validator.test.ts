import { describe, expect, it } from 'vitest';
import { Validator } from '@/Foundation/Http/Validator';
import { JsonSchema } from '@/JsonSchema';

/**
 * Validate data through the framework Validator with rules derived from a
 * schema (Laravel: JsonSchema::rules feeding Validator::make).
 */
async function check(schema: Parameters<typeof JsonSchema.rules>[0], data: Record<string, unknown>) {
  const validator = new Validator(data, JsonSchema.rules(schema));
  const passes = await validator.validate();

  return { passes, errors: validator.errors().getMessages(), validated: validator.validated() };
}

describe('JsonSchema derived validation rules', () => {
  it('validates the fluent ticket example through the Validator', async () => {
    const schema = JsonSchema.object({
      name: JsonSchema.string().required(),
      age: JsonSchema.integer().min(18).nullable(),
    });

    expect((await check(schema, { name: 'Ada', age: 36 })).passes).toBe(true);
    expect((await check(schema, { name: 'Ada', age: null })).passes).toBe(true);
    expect((await check(schema, { name: 'Ada' })).passes).toBe(true);

    const missing = await check(schema, {});
    expect(missing.passes).toBe(false);
    expect(missing.errors['name']).toBeDefined();

    const young = await check(schema, { name: 'Ada', age: 17 });
    expect(young.passes).toBe(false);
    expect(young.errors['age']).toEqual(['The age must be at least 18.']);

    const notInt = await check(schema, { name: 'Ada', age: 18.5 });
    expect(notInt.passes).toBe(false);

    const wrongType = await check(schema, { name: 42 });
    expect(wrongType.passes).toBe(false);
  });

  it('validates nested objects with required keys', async () => {
    const schema = JsonSchema.object({
      profile: JsonSchema.object({
        email: JsonSchema.string().format('email').required(),
        age: JsonSchema.integer(),
      }).required(),
    });

    expect((await check(schema, { profile: { email: 'a@b.io' } })).passes).toBe(true);

    const missingKey = await check(schema, { profile: {} });
    expect(missingKey.passes).toBe(false);
    expect(missingKey.errors['profile']).toBeDefined();

    const badEmail = await check(schema, { profile: { email: 'nope' } });
    expect(badEmail.passes).toBe(false);
    expect(badEmail.errors['profile.email']).toBeDefined();

    // An absent parent passes the child's `sometimes` but fails the parent's `required`
    const absent = await check(schema, {});
    expect(absent.passes).toBe(false);
    expect(absent.errors['profile']).toBeDefined();
    expect(absent.errors['profile.email']).toBeUndefined();
  });

  it('validates arrays of items through wildcard attributes', async () => {
    const schema = JsonSchema.object({
      tags: JsonSchema.array().items(JsonSchema.string().min(2)).required(),
    });

    expect((await check(schema, { tags: ['ab', 'cd'] })).passes).toBe(true);

    const badItem = await check(schema, { tags: ['ab', 'c'] });
    expect(badItem.passes).toBe(false);
    expect(badItem.errors['tags.1']).toBeDefined();

    expect((await check(schema, { tags: 'ab' })).passes).toBe(false);
  });

  it('honours additionalProperties:false', async () => {
    const schema = JsonSchema.object({
      login: JsonSchema.object({
        email: JsonSchema.string().required(),
        password: JsonSchema.string().required(),
      })
        .withoutAdditionalProperties()
        .required(),
    });

    expect((await check(schema, { login: { email: 'a@b.io', password: 'secret' } })).passes).toBe(true);

    const extra = await check(schema, { login: { email: 'a@b.io', password: 'secret', admin: true } });
    expect(extra.passes).toBe(false);
    expect(extra.errors['login']).toBeDefined();

    const empty = JsonSchema.object({ box: JsonSchema.object().withoutAdditionalProperties().required() });
    expect((await check(empty, { box: {} })).passes).toBe(true);
    expect((await check(empty, { box: { a: 1 } })).passes).toBe(false);
  });

  it('enforces uniqueItems comparing nested structures by content', async () => {
    const schema = JsonSchema.object({
      ids: JsonSchema.array().items(JsonSchema.string()).unique().required(),
      points: JsonSchema.array()
        .items(JsonSchema.object({ x: JsonSchema.string(), y: JsonSchema.string() }))
        .unique(),
    });

    expect((await check(schema, { ids: ['a', 'b'], points: [{ x: '1', y: '2' }] })).passes).toBe(true);

    const dupScalars = await check(schema, { ids: ['a', 'a'] });
    expect(dupScalars.passes).toBe(false);
    expect(dupScalars.errors['ids']).toEqual(['The ids must not have duplicates.']);

    const dupObjects = await check(schema, {
      ids: ['a'],
      points: [
        { x: '1', y: '2' },
        { y: '2', x: '1' },
      ],
    });
    expect(dupObjects.passes).toBe(false);
    expect(dupObjects.errors['points']).toBeDefined();
  });

  it('enforces minItems/maxItems by counting arrays', async () => {
    const schema = JsonSchema.object({ tags: JsonSchema.array().min(2).max(3).required() });

    expect((await check(schema, { tags: ['a', 'b'] })).passes).toBe(true);
    expect((await check(schema, { tags: ['a'] })).passes).toBe(false);
    expect((await check(schema, { tags: ['a', 'b', 'c', 'd'] })).passes).toBe(false);
  });

  it('validates anyOf and union branches, passing when one matches', async () => {
    const schema = JsonSchema.fromArray({
      type: 'object',
      properties: {
        id: {
          anyOf: [
            { type: 'string', format: 'uuid' },
            { type: 'integer', minimum: 1 },
          ],
        },
        either: { type: ['string', 'integer'] },
      },
      required: ['id'],
    });

    expect((await check(schema, { id: 42, either: 'x' })).passes).toBe(true);
    expect((await check(schema, { id: '2f7df7f4-bf37-4f56-bb13-0e52632fdf0a', either: 3 })).passes).toBe(true);

    const neither = await check(schema, { id: -5 });
    expect(neither.passes).toBe(false);
    expect(neither.errors['id']).toEqual(['The id must satisfy at least one rule.']);

    const badUnion = await check(schema, { id: 1, either: 1.5 });
    expect(badUnion.passes).toBe(false);
  });

  it('treats an anyOf with a null branch as nullable', async () => {
    const schema = JsonSchema.fromArray({
      type: 'object',
      properties: { nickname: { anyOf: [{ type: 'string', minLength: 2 }, { type: 'null' }] } },
    });

    expect((await check(schema, { nickname: null })).passes).toBe(true);
    expect((await check(schema, { nickname: 'ab' })).passes).toBe(true);
    expect((await check(schema, { nickname: 'a' })).passes).toBe(false);
    expect((await check(schema, { nickname: 5 })).passes).toBe(false);
  });

  it('validates scalar and structured enums', async () => {
    const schema = JsonSchema.fromArray({
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['draft', 'live'] },
        pair: {
          type: 'array',
          enum: [
            ['a', 'b'],
            ['c', 'd'],
          ],
        },
      },
      required: ['status', 'pair'],
    });

    expect((await check(schema, { status: 'live', pair: ['c', 'd'] })).passes).toBe(true);

    const badStatus = await check(schema, { status: 'archived', pair: ['a', 'b'] });
    expect(badStatus.passes).toBe(false);
    expect(badStatus.errors['status']).toEqual(['The selected status is invalid.']);

    const badPair = await check(schema, { status: 'draft', pair: ['a', 'c'] });
    expect(badPair.passes).toBe(false);
    expect(badPair.errors['pair']).toEqual(['The selected pair is invalid.']);
  });

  it('validates formats, patterns and exclusive bounds', async () => {
    const schema = JsonSchema.fromArray({
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email' },
        slug: { type: 'string', pattern: '^[a-z-]+$' },
        score: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 10 },
        stamp: { type: 'string', format: 'date' },
        seenAt: { type: 'string', format: 'date-time' },
      },
      required: ['email'],
    });

    expect(
      (
        await check(schema, {
          email: 'me@example.com',
          slug: 'a-OK'.toLowerCase(),
          score: 5,
          stamp: '2026-12-22',
          seenAt: '2026-12-22T10:20:30Z',
        })
      ).passes
    ).toBe(true);

    const failures = await check(schema, {
      email: 'me@example.com',
      slug: 'NOPE',
      score: 0,
      stamp: '22-12-2026',
      seenAt: 'yesterday',
    });
    expect(failures.passes).toBe(false);
    expect(Object.keys(failures.errors).sort()).toEqual(['score', 'seenAt', 'slug', 'stamp']);
  });

  it('rejects empty strings for present-but-non-nullable attributes and keeps sometimes semantics', async () => {
    const schema = JsonSchema.object({
      title: JsonSchema.string().required(),
      subtitle: JsonSchema.string(),
    });

    expect((await check(schema, { title: 'x' })).passes).toBe(true);
    expect((await check(schema, { title: 'x', subtitle: undefined })).passes).toBe(true);

    const empty = await check(schema, { title: 'x', subtitle: '' });
    expect(empty.passes).toBe(false);
    expect(empty.errors['subtitle']).toEqual(['The subtitle must have a value.']);
  });

  it('resolves property keys containing literal dots through escaped attributes', async () => {
    const schema = JsonSchema.object({
      'first.name': JsonSchema.string().required(),
    });

    expect((await check(schema, { 'first.name': 'Ada' })).passes).toBe(true);

    const missing = await check(schema, {});
    expect(missing.passes).toBe(false);
    // Error keys carry the escaped attribute, like Laravel's rule keys
    expect(missing.errors['first\\.name']).toBeDefined();
  });

  it('returns the validated payload', async () => {
    const schema = JsonSchema.object({
      name: JsonSchema.string().required(),
      tags: JsonSchema.array().items(JsonSchema.string()).required(),
    });

    const { passes, validated } = await check(schema, { name: 'Ada', tags: ['x', 'y'] });
    expect(passes).toBe(true);
    expect(validated).toEqual({ name: 'Ada', tags: ['x', 'y'] });
  });

  it('treats a literal __proto__ property name as ordinary schema/data surface', async () => {
    const schema = JsonSchema.object({ ['__proto__']: JsonSchema.string().required() });
    const rules = JsonSchema.rules(schema);
    expect(rules['__proto__']).toBeDefined();

    const ok = new Validator(JSON.parse('{"__proto__":"x"}'), rules);
    expect(await ok.validate()).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(ok.validated(), '__proto__')).toBe(true);

    const missing = new Validator({}, rules);
    await missing.validate();
    expect(missing.fails()).toBe(true);
    expect(Object.getPrototypeOf(missing.validated()) === Object.prototype).toBe(true);
  });

  it('fails with a bounded error on self-referential schemas instead of overflowing', async () => {
    const cyclic: Record<string, unknown> = { type: 'object', properties: {} };
    (cyclic.properties as Record<string, unknown>)['self'] = { $ref: '#' };

    expect(() => JsonSchema.fromArray(cyclic)).toThrowError(/Circular JSON Schema \$ref \[#\] detected/);

    // A type wired to itself still stops at the serialization guard...
    const node = JsonSchema.object({});
    node.properties({ next: node });
    expect(() => JsonSchema.rules(node)).toThrowError(/circular type reference/);
  });

  it('bounds oversized raw schemas passed straight to rules()', () => {
    const properties: Record<string, unknown> = {};

    for (let i = 0; i <= JsonSchema.MAX_NODES; i++) {
      properties[`p${i}`] = { type: 'string' };
    }

    expect(() => JsonSchema.rules({ type: 'object', properties })).toThrowError(/expands beyond \[20000\] fragments/);
  });
});
