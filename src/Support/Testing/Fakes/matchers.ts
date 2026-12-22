/**
 * Shared fake matchers
 *
 * The one predicate/matcher vocabulary every framework fake uses for its
 * assertions, so fakes never drift into subtly different matching semantics:
 *
 * - a string matches on the candidate's class name or `displayName()`;
 * - a class constructor matches with `instanceof` (subclasses included);
 * - an instance matches by identity first, then by constructor name;
 * - an arrow/predicate function is invoked with the candidate.
 *
 * @example
 * ```typescript
 * matchesRecord(new ProcessPodcast(3), ProcessPodcast);           // class
 * matchesRecord(new ProcessPodcast(3), 'ProcessPodcast');         // name
 * matchesRecord(new ProcessPodcast(3), (job) => job.id === 3);    // predicate
 * describeMatcher((job) => job.id === 3);                         // '<predicate>'
 * ```
 */

/**
 * Anything a fake can select a recorded subject with: a class name, a class,
 * an instance, or a predicate.
 */
export type FakeMatcher<T extends object = object> =
  | string
  | (new (...args: any[]) => T)
  | ((candidate: T) => boolean)
  | T;

/**
 * Whether a recorded candidate matches the matcher.
 */
export function matchesRecord<T extends object>(candidate: T, matcher: FakeMatcher<T>): boolean {
  if (typeof matcher === 'string') {
    return constructorName(candidate) === matcher || displayName(candidate) === matcher;
  }

  if (typeof matcher === 'function') {
    // ES classes always carry a prototype; closures/predicates never do,
    // which is how the two function-shaped matchers are told apart.
    if ((matcher as any).prototype !== undefined) {
      return candidate instanceof (matcher as new (...args: any[]) => T);
    }

    return Boolean((matcher as (candidate: T) => boolean)(candidate));
  }

  if (matcher === candidate) {
    return true;
  }

  return constructorName(matcher as object) === constructorName(candidate);
}

/**
 * Filter recorded candidates down to those matching the matcher.
 */
export function filterRecords<T extends object>(records: readonly T[], matcher: FakeMatcher<T>): T[] {
  return records.filter((record) => matchesRecord(record, matcher));
}

/**
 * Human-readable form of a matcher for assertion failure messages.
 *
 * @param matcher - The matcher being described
 * @param fallback - Label for anonymous classes/instances without a name
 */
export function describeMatcher<T extends object>(matcher: FakeMatcher<T>, fallback = '<matcher>'): string {
  if (typeof matcher === 'string') {
    return matcher;
  }

  if (typeof matcher === 'function') {
    if ((matcher as any).prototype === undefined) {
      return '<predicate>';
    }

    return matcher.name || fallback;
  }

  if (matcher && typeof matcher === 'object') {
    return constructorName(matcher) || fallback;
  }

  return fallback;
}

function constructorName(candidate: object): string {
  return candidate.constructor?.name ?? '';
}

function displayName(candidate: object): string {
  const name = (candidate as any).displayName;

  return typeof name === 'function' ? String(name.call(candidate)) : '';
}
