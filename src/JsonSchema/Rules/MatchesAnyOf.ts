import type { ValidationRuleObject } from '@/Foundation/Http/Validator';
import { BaseRule } from '@/Foundation/Http/Rules/Base';
import { Validator } from '@/Foundation/Http/Validator';

/**
 * Passes when the value satisfies at least one `anyOf` branch.
 *
 * Each branch is the full rule set the ValidationRules converter derived
 * for one schema, keyed under a flat "value" attribute (like Laravel's
 * Illuminate\JsonSchema\Rules\MatchesAnyOf), so nested object/array
 * branches expand inside the nested validator without leaking wildcard
 * paths of the outer attribute.
 */
export class MatchesAnyOf extends BaseRule {
  /**
   * @param branches The rules for each branch, keyed under "value".
   */
  constructor(private branches: Array<Record<string, Array<string | ValidationRuleObject>>>) {
    super('any_of');
    this.invokable = true;
  }

  async passes(_attribute: string, value: any): Promise<boolean> {
    for (const rules of this.branches) {
      const validator = new Validator({ value }, rules);

      if (await validator.validate()) {
        return true;
      }
    }

    return false;
  }

  messageFor(attribute: string): string {
    return `The ${attribute} must satisfy at least one rule.`;
  }
}
