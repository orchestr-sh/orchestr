import type { ValidationRuleObject } from '@/Foundation/Http/Validator';
import { Rule } from '@/Foundation/Http/Rule';
import { Arr } from '@/Support/Arr';
import { JsonSchemaException } from './Exceptions/JsonSchemaException';
import { DistinctArrayItems } from './Rules/DistinctArrayItems';
import { MatchesAnyOf } from './Rules/MatchesAnyOf';
import { MatchesEnum } from './Rules/MatchesEnum';
import { RejectAdditionalProperties } from './Rules/RejectAdditionalProperties';
import { RejectEmptyString } from './Rules/RejectEmptyString';
import { MAX_NODES, isPlainObject, type SchemaArray } from './support';
import { Type } from './Types/Type';

/**
 * One converted rule: a string rule or an invokable rule object, exactly
 * what the framework Validator accepts per attribute.
 */
export type DerivedRule = string | ValidationRuleObject;

/**
 * Converts the supported JSON Schema subset into Laravel-style validation
 * rules (Laravel: Illuminate\JsonSchema\ValidationRules).
 *
 * The conversion walks schema fragments and emits one entry per concrete
 * attribute: nested objects become dot paths (property names containing
 * dots are escaped with a backslash, like Illuminate's rule keys), array
 * items become `attribute.*` wildcard paths, and `anyOf`/multi-type unions
 * collapse into the invokable MatchesAnyOf rule. Recursion is bounded by
 * the shared MAX_NODES fragment budget.
 */
export class ValidationRules {
  /**
   * The number of schema fragments converted so far.
   */
  protected nodes = 0;

  /**
   * Get the validation rules for the properties of the given object schema.
   *
   * @throws JsonSchemaException
   */
  static for(schema: Type | SchemaArray): Record<string, DerivedRule[]> {
    return new ValidationRules().properties(schema instanceof Type ? schema.toArray() : schema);
  }

  /**
   * Get the rules for each property of an object schema, keyed under the
   * given prefix.
   */
  protected properties(schema: SchemaArray, prefix: string | null = null): Record<string, DerivedRule[]> {
    const required = this.requiredList(schema);
    const rules: Record<string, DerivedRule[]> = {};

    for (const [name, property] of Object.entries((schema['properties'] ?? {}) as Record<string, unknown>)) {
      let attribute = name.replace(/\./g, '\\.');

      if (prefix !== null) {
        attribute = `${prefix}.${attribute}`;
      }

      // Own-data assignment (not Object.assign/spread re-merge) so a
      // property literally named "__proto__" becomes a real attribute key
      // without copying the accumulated map on every property...
      const derived = this.rules(property as SchemaArray, attribute, required.includes(String(name)), prefix !== null);

      for (const [key, keyRules] of Object.entries(derived)) {
        Object.defineProperty(rules, key, { value: keyRules, enumerable: true, writable: true, configurable: true });
      }
    }

    return rules;
  }

  /**
   * Get the rules for one value and everything nested inside it.
   *
   * @throws JsonSchemaException
   */
  protected rules(
    schema: SchemaArray,
    attribute: string,
    required: boolean,
    nested = false
  ): Record<string, DerivedRule[]> {
    if (++this.nodes > MAX_NODES) {
      throw new JsonSchemaException(
        `The JSON Schema is too large to convert to validation rules; it expands beyond [${MAX_NODES}] fragments.`
      );
    }

    if (!isPlainObject(schema)) {
      throw new JsonSchemaException(
        `Unable to represent the schema for [${attribute}]; boolean schemas are not supported.`
      );
    }

    const rules = this.presenceRules(schema, required, nested);
    const composition = schema['anyOf'];

    if (composition !== undefined && composition !== null) {
      if (!Array.isArray(composition)) {
        throw new JsonSchemaException('The JSON Schema [anyOf] constraint must be a list of schemas.');
      }

      return { [attribute]: [...rules, this.anyOf(composition), ...this.enumRules(schema)] };
    }

    const types = this.types(schema);

    if (types.length > 1) {
      const branches = types.map((type) => ({ ...schema, type }));

      return { [attribute]: [...rules, this.anyOf(branches)] };
    }

    const type = types[0] ?? null;

    return {
      ...{ [attribute]: [...rules, ...this.typeRules(type, schema)] },
      ...this.nestedRules(type, schema, attribute),
    };
  }

  /**
   * Get the rules that decide when the value must be present.
   */
  protected presenceRules(schema: SchemaArray, required: boolean, nested: boolean): Array<DerivedRule> {
    const nullable = this.isNullable(schema);

    if (required && !nested) {
      return nullable ? ['present', 'nullable', new RejectEmptyString()] : ['required'];
    }

    if (nullable) {
      return ['sometimes', 'nullable', new RejectEmptyString()];
    }

    // A nested required key is enforced by its parent's "required_array_keys",
    // so an absent parent passes...
    return required ? ['sometimes', 'filled'] : ['sometimes', new RejectEmptyString()];
  }

  /**
   * Get the rules for the items or properties nested inside the value.
   */
  protected nestedRules(type: string | null, schema: SchemaArray, attribute: string): Record<string, DerivedRule[]> {
    if (type === 'object') {
      return this.properties(schema, attribute);
    }

    if (type !== 'array') {
      return {};
    }

    const items = schema['items'];

    if (items === undefined || items === null) {
      return {};
    }

    // `uniqueItems` is enforced by the DistinctArrayItems rule on the array
    // attribute itself (arrayRules): Laravel pins it to "attribute.* =>
    // distinct:strict" which compares sibling attributes, something the
    // Orchestr Validator only does on the array value.
    return this.rules(items as SchemaArray, `${attribute}.*`, false);
  }

  /**
   * Get the rules a value of the given type must pass.
   */
  protected typeRules(type: string | null, schema: SchemaArray): Array<DerivedRule> {
    const rules: Array<DerivedRule> = [];

    switch (type) {
      case 'string':
        rules.push('string', ...this.stringRules(schema));
        break;
      case 'integer':
        rules.push('integer', ...this.numberRules(schema));
        break;
      case 'number':
        rules.push('numeric', ...this.numberRules(schema));
        break;
      case 'boolean':
        rules.push('boolean');
        break;
      case 'array':
        rules.push(...this.arrayRules(schema));
        break;
      case 'object':
        rules.push(...this.objectRules(schema));
        break;
      default:
        break;
    }

    return [...rules, ...this.enumRules(schema)];
  }

  /**
   * Get the length, pattern, and format rules for a string schema.
   */
  protected stringRules(schema: SchemaArray): Array<string> {
    const rules = this.bounds(schema, 'minLength', 'maxLength');

    if (schema['pattern'] !== undefined && schema['pattern'] !== null) {
      // Orchestr's "regex" rule takes a delimiter-free pattern (like
      // Rule::regex()), so no "/" escaping is needed as in Laravel.
      rules.push(`regex:${String(schema['pattern'] as string)}`);
    }

    return [...rules, ...this.formatRules((schema['format'] ?? null) as string | null)];
  }

  /**
   * Get the rules for the given string format.
   *
   * Laravel maps "date" onto the date_format rule, which the Orchestr
   * Validator does not ship; the equivalent anchored regex keeps the
   * derived rules executable against the existing registry.
   */
  protected formatRules(format: string | null): Array<string> {
    switch (format) {
      case 'email':
        return ['email'];
      case 'uri':
      case 'url':
        return ['url'];
      case 'uuid':
        return ['uuid'];
      case 'date':
        return ['regex:^\\d{4}-\\d{2}-\\d{2}$'];
      case 'date-time':
        return ['regex:^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?([zZ]|[+-]\\d{2}:\\d{2})$', 'date'];
      default:
        return [];
    }
  }

  /**
   * Get the bound and "multiple_of" rules for a numeric schema.
   */
  protected numberRules(schema: SchemaArray): Array<string> {
    const rules = this.bounds(schema, 'minimum', 'maximum');

    if (
      schema['exclusiveMinimum'] !== undefined &&
      schema['exclusiveMinimum'] !== null &&
      this.isNumeric(schema['exclusiveMinimum'])
    ) {
      rules.push(`gt:${String(schema['exclusiveMinimum'] as string | number)}`);
    }

    if (
      schema['exclusiveMaximum'] !== undefined &&
      schema['exclusiveMaximum'] !== null &&
      this.isNumeric(schema['exclusiveMaximum'])
    ) {
      rules.push(`lt:${String(schema['exclusiveMaximum'] as string | number)}`);
    }

    if (schema['multipleOf'] !== undefined && schema['multipleOf'] !== null) {
      rules.push(`multiple_of:${String(schema['multipleOf'] as string | number)}`);
    }

    return rules;
  }

  /**
   * Get the rules an array value must pass.
   */
  protected arrayRules(schema: SchemaArray): Array<DerivedRule> {
    const rules: Array<DerivedRule> = ['list', ...this.bounds(schema, 'minItems', 'maxItems')];

    if (schema['uniqueItems'] === true) {
      rules.push(new DistinctArrayItems());
    }

    return rules;
  }

  /**
   * Get the rules an object value must pass.
   */
  protected objectRules(schema: SchemaArray): Array<DerivedRule> {
    const rules: Array<DerivedRule> = ['array'];

    if (schema['additionalProperties'] === false) {
      const keys = Object.keys((schema['properties'] ?? {}) as Record<string, unknown>).map(String);

      if (keys.length === 0) {
        // Laravel emits "max:0" here (PHP counts arrays); Orchestr's size
        // rules do not count plain objects, so the invokable rule covers it.
        rules.push(new RejectAdditionalProperties());
      } else {
        rules.push(`array:${this.parameters(keys)}`);
      }
    }

    const required = this.requiredList(schema);

    if (required.length > 0) {
      rules.push(`required_array_keys:${this.parameters(required)}`);
    }

    return rules;
  }

  /**
   * Get the rule that restricts the value to the schema's enumerated values.
   */
  protected enumRules(schema: SchemaArray): Array<DerivedRule> {
    const values = schema['enum'];

    if (values === undefined || values === null) {
      return [];
    }

    if (!Array.isArray(values)) {
      throw new JsonSchemaException('The JSON Schema [enum] constraint must be a list of values.');
    }

    const isStructured = (value: unknown) => isPlainObject(value) || Array.isArray(value);

    return values.some(isStructured) ? [new MatchesEnum(values)] : [Rule.in(values.map(String))];
  }

  /**
   * Get the rule that passes when the value matches any of the given schemas.
   */
  protected anyOf(branches: Array<unknown>): MatchesAnyOf {
    const entries: Array<SchemaArray> = [];

    for (const branch of branches) {
      if (!isPlainObject(branch)) {
        throw new JsonSchemaException(
          'Unable to represent the schema for an anyOf branch; boolean schemas are not supported.'
        );
      }

      if (branch['type'] === 'null') {
        continue;
      }

      entries.push(branch);
    }

    return new MatchesAnyOf(entries.map((branch) => this.rules(branch, 'value', true)));
  }

  /**
   * Get the "min" and "max" rules for the given schema keywords.
   */
  protected bounds(schema: SchemaArray, min: string, max: string): Array<string> {
    const rules: Array<string> = [];

    if (schema[min] !== undefined && schema[min] !== null) {
      rules.push(`min:${String(schema[min] as string | number)}`);
    }

    if (schema[max] !== undefined && schema[max] !== null) {
      rules.push(`max:${String(schema[max] as string | number)}`);
    }

    return rules;
  }

  /**
   * Get the types the schema allows, other than "null".
   */
  protected types(schema: SchemaArray): Array<string> {
    return Arr.wrap(schema['type'] ?? null)
      .filter((type) => type !== 'null')
      .map(String);
  }

  /**
   * Determine if the schema allows a null value.
   */
  protected isNullable(schema: SchemaArray): boolean {
    if (Arr.wrap(schema['type'] ?? null).includes('null')) {
      return true;
    }

    const branches = schema['anyOf'];

    return Array.isArray(branches) && branches.some((branch) => isPlainObject(branch) && branch['type'] === 'null');
  }

  /**
   * The schema's `required` list as plain strings.
   */
  protected requiredList(schema: SchemaArray): Array<string> {
    const required = schema['required'];

    if (required === undefined || required === null) {
      return [];
    }

    if (!Array.isArray(required)) {
      throw new JsonSchemaException('The JSON Schema [required] constraint must be a list of key names.');
    }

    return required.map(String);
  }

  /**
   * Join the given values into a rule parameter list (Orchestr splits
   * parameters on commas/colons, so no quoting is applied as in Laravel).
   */
  protected parameters(values: Array<string>): string {
    return values.join(',');
  }

  /**
   * Whether the raw keyword value is numeric.
   */
  protected isNumeric(value: unknown): boolean {
    return typeof value === 'number'
      ? Number.isFinite(value)
      : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
  }
}
