/**
 * Fake process handlers
 *
 * The registry behind `Process.fake()`: how a fake definition (a command
 * pattern mapped to a result, a lifecycle description, a sequence, a
 * shorthand payload or a callback) becomes a lookup table, and which entry
 * applies to a given command. Mirrors the pieces Illuminate\Process keeps
 * spread over Factory and PendingProcess (`$fakeHandlers`, `Factory::fake()`,
 * `PendingProcess::fakeFor()`), gathered here so the factory, the pending
 * builder and the assertions share one matching rule (DRY).
 *
 * Laravel resolves fakes in registration order and lets `'*'` catch
 * everything. This table additionally:
 *  - picks the *most specific* applicable pattern, so `'git commit *'`
 *    beats `'git *'` no matter which was registered first;
 *  - matches array commands against their plain argv as well as the
 *    shell-quoted command line, so `'git *'` answers `['git', 'commit']`.
 */

import { Str } from '@/Support/Str';
import type { ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import type { FakeProcessDescription } from './FakeProcessDescription';
import type { ProcessCommand, PendingProcess } from './PendingProcess';
import { FakeProcessResult } from './FakeProcessResult';
import { FakeProcessSequence } from './FakeProcessSequence';

/** Anything a fake may answer with before the pending process resolves it */
export type FakeProcessValue =
  | FakeProcessResult
  | FakeProcessDescription
  | FakeProcessSequence
  | ProcessResultContract
  | Error
  | ProcessCommand
  | number;

/** A fake callback receives the pending process, like Laravel's `$fake($this)` */
export type FakeProcessHandler = (pending: PendingProcess) => FakeProcessValue | Promise<FakeProcessValue>;

/** `Process.fake({ 'git *': ..., 'ls -la': ... })`, or a list of fakes */
export type FakeProcessDefinition =
  | Record<string, FakeProcessValue | FakeProcessHandler>
  | Array<FakeProcessValue | FakeProcessHandler>;

/** One registered pattern plus the callback answering it */
export interface FakeProcessHandlerEntry {
  /** The command pattern, `'*'` for the catch-all */
  pattern: string;

  /** The callback producing the fake value */
  handler: FakeProcessHandler;

  /** Registration order, used to break specificity ties */
  order: number;
}

/**
 * Turn a `fake()` argument into handler entries.
 *
 * A null definition answers everything with an empty successful result, a
 * callback becomes the catch-all, and a map keys each fake by its command
 * pattern - numeric keys collapse onto `'*'`, exactly like Laravel's
 * `fake(['ls -la'])` shorthand.
 */
export function normalizeFakeHandlers(
  definition?: FakeProcessDefinition | FakeProcessHandler | null
): FakeProcessHandlerEntry[] {
  if (definition === null || definition === undefined) {
    return [{ pattern: '*', handler: () => new FakeProcessResult(), order: 0 }];
  }

  if (typeof definition === 'function') {
    return [{ pattern: '*', handler: definition as FakeProcessHandler, order: 0 }];
  }

  return Object.entries(definition).map(([pattern, value], index) => ({
    pattern: isNumericKey(pattern) ? '*' : pattern,
    handler: toFakeHandler(value),
    order: index,
  }));
}

/**
 * Register incoming fakes over existing ones: a repeated pattern replaces
 * the previous handler but keeps its slot, so ordering stays predictable.
 */
export function mergeFakeHandlers(
  existing: FakeProcessHandlerEntry[],
  incoming: FakeProcessHandlerEntry[]
): FakeProcessHandlerEntry[] {
  const merged = [...existing];

  for (const entry of incoming) {
    const slot = merged.findIndex((candidate) => candidate.pattern === entry.pattern);

    if (slot === -1) {
      merged.push(entry);
    } else {
      merged[slot] = { ...entry, order: slot };
    }
  }

  return merged;
}

/**
 * The most specific registered fake answering the given command: fewest
 * wildcards, then the longest literal text, then registration order.
 */
export function selectFakeHandler(
  entries: FakeProcessHandlerEntry[],
  candidates: string[]
): FakeProcessHandlerEntry | null {
  const matches = entries.filter((entry) => fakePatternMatches(entry.pattern, candidates));

  if (matches.length === 0) {
    return null;
  }

  return matches.reduce((best, candidate) => (isMoreSpecific(candidate, best) ? candidate : best));
}

/**
 * Whether a pattern is the better fit for a command than the current pick
 */
function isMoreSpecific(candidate: FakeProcessHandlerEntry, best: FakeProcessHandlerEntry): boolean {
  const candidateWildcards = wildcardCount(candidate.pattern);
  const bestWildcards = wildcardCount(best.pattern);

  if (candidateWildcards !== bestWildcards) {
    return candidateWildcards < bestWildcards;
  }

  const candidateLiteral = literalLength(candidate.pattern);
  const bestLiteral = literalLength(best.pattern);

  if (candidateLiteral !== bestLiteral) {
    return candidateLiteral > bestLiteral;
  }

  return candidate.order < best.order;
}

/**
 * A fake pattern matches when any rendered form of the command does; the
 * `'*'` catch-all always answers.
 */
function fakePatternMatches(pattern: string, candidates: string[]): boolean {
  return candidates.some((value) => Str.is(pattern, value));
}

/**
 * Every form of an invoked command that patterns and matchers are compared
 * against: the rendered command line first (what results report), then the
 * plain argv for array commands.
 */
export function commandCandidates(pending: PendingProcess): string[] {
  const command = pending.getCommand();

  if (command === null) {
    return [];
  }

  const line = pending.getCommandLine();
  const plain = Array.isArray(command) ? command.join(' ') : command;

  return plain === line ? [line] : [line, plain];
}

/**
 * Whether an invoked command answers to an assertion matcher.
 *
 * Laravel compares the pending command verbatim (`$process->command ===
 * $callback`), so command strings and argument arrays match exactly. The
 * port also accepts the rendered command line, because
 * `run(['git', 'commit'])` is the same invocation as `run('git commit')`
 * to anyone reading the test.
 */
export function commandMatches(matcher: ProcessCommand, pending: PendingProcess): boolean {
  const command = pending.getCommand();

  if (command === null) {
    return false;
  }

  if (Array.isArray(matcher)) {
    return Array.isArray(command) && sameArguments(command, matcher);
  }

  if (typeof command === 'string') {
    return command === matcher;
  }

  return command.join(' ') === matcher || pending.getCommandLine() === matcher;
}

/**
 * Collect the sequences a fake definition registers, so the factory can
 * rewind them when a pattern is (re)registered - a second `fake()` call
 * starts a reused sequence from its first entry again.
 */
export function fakeDefinitionSequences(definition?: FakeProcessDefinition | null): FakeProcessSequence[] {
  if (!definition || typeof definition === 'function') {
    return [];
  }

  const values: unknown[] = Array.isArray(definition) ? definition : Object.values(definition);

  return values.filter((value): value is FakeProcessSequence => value instanceof FakeProcessSequence);
}

/**
 * Wrap a non-callable fake value so the registry only deals with callbacks.
 * A sequence is an object rather than a function, so it stays a value and
 * keeps advancing per command.
 */
function toFakeHandler(value: FakeProcessValue | FakeProcessHandler): FakeProcessHandler {
  return typeof value === 'function' ? (value as FakeProcessHandler) : () => value;
}

function wildcardCount(pattern: string): number {
  return (pattern.match(/\*/g) ?? []).length;
}

function literalLength(pattern: string): number {
  return pattern.replace(/\*/g, '').length;
}

function isNumericKey(key: string): boolean {
  return key.trim() !== '' && !Number.isNaN(Number(key));
}

function sameArguments(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => String(value) === String(right[index]));
}
