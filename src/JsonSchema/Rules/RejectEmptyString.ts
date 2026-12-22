import { BaseRule } from '@/Foundation/Http/Rules/Base';

/**
 * Rejects empty-string values.
 *
 * Laravel's validator skips most rules for an empty string unless the field
 * is required, so only an implicit rule can refuse one; the Orchestr
 * invokable contract runs unconditionally (except for nullable short
 * circuits), matching `Illuminate\JsonSchema\Rules\RejectEmptyString`.
 */
export class RejectEmptyString extends BaseRule {
  constructor() {
    super('reject_empty_string');
    this.invokable = true;
  }

  passes(_attribute: string, value: any): boolean {
    return value !== '';
  }

  messageFor(attribute: string): string {
    return `The ${attribute} must have a value.`;
  }
}
