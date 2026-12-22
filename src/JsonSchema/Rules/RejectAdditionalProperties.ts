import { BaseRule } from '@/Foundation/Http/Rules/Base';
import { isPlainObject } from '../support';

/**
 * Requires an object value to carry no keys at all.
 *
 * Laravel expresses "`additionalProperties: false` on an object with zero
 * declared properties" as the string rule `max:0` (PHP counts arrays);
 * Orchestr's size rules only count arrays, and a JSON object is a plain
 * map in JavaScript, so this invokable rule covers that corner of
 * `Illuminate\JsonSchema\ValidationRules::objectRules()`.
 */
export class RejectAdditionalProperties extends BaseRule {
  constructor() {
    super('reject_additional_properties');
    this.invokable = true;
  }

  passes(_attribute: string, value: any): boolean {
    if (value === undefined || value === null) {
      return true;
    }

    if (Array.isArray(value)) {
      return value.length === 0;
    }

    return isPlainObject(value) ? Object.keys(value).length === 0 : false;
  }

  messageFor(attribute: string): string {
    return `The ${attribute} may not have additional properties.`;
  }
}
