import { BaseRule } from '@/Foundation/Http/Rules/Base';
import { isPlainObject, stableKey } from '../support';

/**
 * Matches the value against an `enum` list that contains objects or arrays.
 *
 * The string "in" rule compares the values as strings, which cannot
 * represent structured members, so this rule compares by content with
 * normalised key order (port of Illuminate\JsonSchema\Rules\MatchesEnum;
 * values are compared strictly, since loose comparison treats "1" and "01"
 * - or true and any non-empty structure - as equal).
 */
export class MatchesEnum extends BaseRule {
  private values: Array<unknown>;

  constructor(values: Array<unknown>) {
    super('matches_enum');
    this.invokable = true;
    this.values = [...values];
  }

  passes(_attribute: string, value: any): boolean {
    return this.matches(value);
  }

  messageFor(attribute: string): string {
    return `The selected ${attribute} is invalid.`;
  }

  /**
   * Determine if the value is one of the enumerated values.
   */
  protected matches(value: unknown): boolean {
    if (!isPlainObject(value) && !Array.isArray(value)) {
      return this.values.some((allowed) => !isPlainObject(allowed) && !Array.isArray(allowed) && allowed === value);
    }

    const normalized = stableKey(value);

    return this.values.some(
      (allowed) => (isPlainObject(allowed) || Array.isArray(allowed)) && stableKey(allowed) === normalized
    );
  }
}
