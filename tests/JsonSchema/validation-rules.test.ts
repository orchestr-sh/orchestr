import { describe, expect, it } from 'vitest';
import type { ValidationRuleObject } from '@/Foundation/Http/Validator';
import { JsonSchema, type DerivedRule, type SchemaArray } from '@/JsonSchema';

/**
 * Collapse a derived rule list into comparable tokens: strings pass
 * through, rule objects contribute their string/invokable name.
 */
const tokens = (rules: Array<DerivedRule> | undefined): Array<string> =>
  (rules ?? []).map((rule) => (typeof rule === 'string' ? rule : String((rule as ValidationRuleObject).rule)));

describe('JsonSchema rule conversion', () => {
  it('derives usable rules for the fluent ticket example', () => {
    const schema = JsonSchema.object({
      name: JsonSchema.string().required(),
      age: JsonSchema.integer().min(18).nullable(),
    });

    const rules = JsonSchema.rules(schema);

    expect(tokens(rules['name'])).toEqual(['required', 'string']);
    expect(tokens(rules['age'])).toEqual(['sometimes', 'nullable', 'reject_empty_string', 'integer', 'min:18']);
  });

  it('uses present+nullable for required nullable top-level attributes', () => {
    const rules = JsonSchema.rules(JsonSchema.object({ nick: JsonSchema.string().required().nullable() }));
    expect(tokens(rules['nick'])).toEqual(['present', 'nullable', 'reject_empty_string', 'string']);
  });

  it('emits nested dot attributes and required_array_keys for object properties', () => {
    const rules = JsonSchema.rules(
      JsonSchema.object({
        profile: JsonSchema.object({ email: JsonSchema.string().required() }).required(),
      })
    );

    expect(tokens(rules['profile'])).toEqual(['required', 'array', 'required_array_keys:email']);
    expect(tokens(rules['profile.email'])).toEqual(['sometimes', 'filled', 'string']);
  });

  it('escapes literal dots in derived attribute names', () => {
    const rules = JsonSchema.rules(JsonSchema.object({ 'first.name': JsonSchema.string().required() }));
    expect(rules['first\\.name']).toBeDefined();
    expect(tokens(rules['first\\.name'])).toEqual(['required', 'string']);
  });

  it('expands array items to wildcard attributes', () => {
    const rules = JsonSchema.rules(
      JsonSchema.object({
        users: JsonSchema.array()
          .items(
            JsonSchema.object({
              email: JsonSchema.string().required().format('email'),
            })
          )
          .required(),
      })
    );

    expect(tokens(rules['users'])).toEqual(['required', 'list']);
    expect(tokens(rules['users.*'])).toEqual([
      'sometimes',
      'reject_empty_string',
      'array',
      'required_array_keys:email',
    ]);
    expect(tokens(rules['users.*.email'])).toEqual(['sometimes', 'filled', 'string', 'email']);
  });

  it('pins additionalProperties:false through the array key list', () => {
    const rules = JsonSchema.rules(
      JsonSchema.object({
        login: JsonSchema.object({ email: JsonSchema.string(), password: JsonSchema.string() })
          .withoutAdditionalProperties()
          .required(),
      })
    );

    expect(tokens(rules['login'])).toEqual(['required', 'array', 'array:email,password']);
  });

  it('falls back to a strict empty-object rule when no keys are declared', () => {
    const strict = JsonSchema.object({ empty: JsonSchema.object().withoutAdditionalProperties().required() });
    expect(tokens(JsonSchema.rules(strict)['empty'])).toEqual(['required', 'array', 'reject_additional_properties']);
  });

  it('enforces uniqueItems on the array value', () => {
    const rules = JsonSchema.rules(
      JsonSchema.object({ tags: JsonSchema.array().items(JsonSchema.string()).unique().min(1).max(3).required() })
    );

    expect(tokens(rules['tags'])).toEqual(['required', 'list', 'min:1', 'max:3', 'distinct_array_items']);
  });

  it('maps scalar enums to the in rule and structured enums to a custom rule', () => {
    const rules = JsonSchema.rules(
      JsonSchema.object({ status: JsonSchema.string().enum(['draft', 'live']).required() })
    );

    expect(tokens(rules['status'])).toEqual(['required', 'string', 'in:draft,live']);

    const withEnum = JsonSchema.rules(
      JsonSchema.fromArray({
        type: 'object',
        properties: { pick: { type: 'array', enum: [['a'], ['b']] } },
        required: ['pick'],
      })
    );

    expect(tokens(withEnum['pick'])).toEqual(['required', 'list', 'matches_enum']);
  });

  it('converts string formats to the framework rules', () => {
    const rules = JsonSchema.rules(
      JsonSchema.object({
        email: JsonSchema.string().format('email').required(),
        site: JsonSchema.string().format('uri').required(),
        token: JsonSchema.string().format('uuid').required(),
        day: JsonSchema.string().format('date').required(),
        at: JsonSchema.string().format('date-time').required(),
        unknown: JsonSchema.string().format('hostname').required(),
      })
    );

    expect(tokens(rules['email'])).toEqual(['required', 'string', 'email']);
    expect(tokens(rules['site'])).toEqual(['required', 'string', 'url']);
    expect(tokens(rules['token'])).toEqual(['required', 'string', 'uuid']);
    expect(tokens(rules['day'])).toEqual(['required', 'string', 'regex:^\\d{4}-\\d{2}-\\d{2}$']);
    expect(tokens(rules['at'])).toEqual([
      'required',
      'string',
      'regex:^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?([zZ]|[+-]\\d{2}:\\d{2})$',
      'date',
    ]);
    expect(tokens(rules['unknown'])).toEqual(['required', 'string']);
  });

  it('keeps colon-containing regex patterns intact through rule parsing', () => {
    const rules = JsonSchema.rules(
      JsonSchema.object({ time: JsonSchema.string().pattern('^\\d{2}:\\d{2}$').required() })
    );

    expect(tokens(rules['time'])).toEqual(['required', 'string', 'regex:^\\d{2}:\\d{2}$']);
  });

  it('converts numeric bounds including exclusive ones', () => {
    const rules = JsonSchema.rules(
      JsonSchema.object({
        n: JsonSchema.number().min(1).max(9).exclusiveMin(1).exclusiveMax(9).multipleOf(0.5).required(),
      })
    );

    expect(tokens(rules['n'])).toEqual(['required', 'numeric', 'min:1', 'max:9', 'gt:1', 'lt:9', 'multiple_of:0.5']);
  });

  it('routes multi-type unions through the any_of invokable rule', () => {
    const rules = JsonSchema.rules(JsonSchema.object({ x: JsonSchema.union(['string', 'integer']).required() }));
    expect(tokens(rules['x'])).toEqual(['required', 'any_of']);
  });

  it('routes anyOf compositions through the any_of rule plus outer enums', () => {
    const rules = JsonSchema.rules(
      JsonSchema.fromArray({
        type: 'object',
        properties: {
          choice: { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }], enum: ['a', 1, null] },
        },
        required: ['choice'],
      })
    );

    expect(tokens(rules['choice'])).toEqual(['present', 'nullable', 'reject_empty_string', 'any_of', 'in:a,1,null']);
  });

  it('accepts raw schema arrays as well as types', () => {
    const schema: SchemaArray = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'integer', minimum: 2 } },
      required: ['a'],
    };

    const rules = JsonSchema.rules(schema);
    expect(tokens(rules['a'])).toEqual(['required', 'string']);
    expect(tokens(rules['b'])).toEqual(['sometimes', 'reject_empty_string', 'integer', 'min:2']);
    expect(rules).toEqual(JsonSchema.rules(JsonSchema.fromArray(schema)));
  });

  it('bounds rule expansion with the shared MAX_NODES budget', () => {
    const properties: Record<string, unknown> = {};

    for (let i = 0; i <= JsonSchema.MAX_NODES; i++) {
      properties[`p${i}`] = { type: 'string' };
    }

    expect(() => JsonSchema.rules({ type: 'object', properties })).toThrowError(
      /too large to convert to validation rules; it expands beyond \[20000\] fragments/
    );
  });

  it('rejects malformed raw schemas instead of guessing', () => {
    expect(() => JsonSchema.rules({ type: 'object', properties: { a: true } })).toThrowError(
      /boolean schemas are not supported/
    );
    expect(() => JsonSchema.rules({ type: 'object', properties: { a: { type: 'string', anyOf: 'x' } } })).toThrowError(
      /\[anyOf\] constraint must be a list/
    );
  });
});
