import { BaseRule } from '@/Foundation/Http/Rules/Base';
import { stableKey } from '../support';

/**
 * Enforces `uniqueItems` on array values.
 *
 * Laravel's "distinct" rule does not compare array items (its wildcard form
 * compares sibling attributes), so this rule compares the items of the
 * value itself by content, normalising nested objects first so key order
 * does not affect the comparison (port of
 * `Illuminate\JsonSchema\Rules\DistinctArrayItems`, extended to cover
 * scalar items too because Orchestr's "distinct" rule cannot be bound to
 * wildcard siblings).
 */
export class DistinctArrayItems extends BaseRule {
  constructor() {
    super('distinct_array_items');
    this.invokable = true;
  }

  passes(_attribute: string, value: any): boolean {
    if (!Array.isArray(value)) {
      return true;
    }

    const seen = new Set<string>();

    for (const item of value) {
      const key = stableKey(item);

      if (seen.has(key)) {
        return false;
      }

      seen.add(key);
    }

    return true;
  }

  messageFor(attribute: string): string {
    return `The ${attribute} must not have duplicates.`;
  }
}
