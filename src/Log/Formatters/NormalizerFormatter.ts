/**
 * NormalizerFormatter - the shared value-normalization backbone
 * Laravel: Monolog\Formatter\NormalizerFormatter
 *
 * Every presentation (line, JSON, Slack) has to turn the record's `context`
 * and `extra` bags into something safe to serialize, and none of them should
 * reinvent that (DRY). This base does the one hard job and hands subclasses
 * the result:
 *
 * - **exceptions** become a structured object carrying the message, class,
 *   file/line, a parsed stack, and the whole *previous/cause* chain, so a
 *   logged `Error` is readable in the line and JSON output rather than `{}`
 *   (its properties are non-enumerable) - message + stack + causes;
 * - **secret/hidden values never leak** (ticket 049 integration): keys listed
 *   in `redact` render as a placeholder, and the shared WeakSet also breaks
 *   circular references to `[Circular]` instead of throwing inside a log call;
 * - primitives, Dates (ISO), arrays and plain objects pass through normalized.
 *
 * It is not a formatter on its own: it produces normalized *data*, and the
 * concrete formatters decide how that data is laid out.
 */

import type { LogRecord } from '@/Log/Contracts/Logging';

export interface NormalizerOptions {
  /** Keys whose values must never appear in output (integrates ticket 049) */
  redact?: string[];
  /** Text substituted for redacted values */
  redaction?: string;
}

export class NormalizerFormatter {
  protected redact: Set<string>;

  protected redaction: string;

  /** Depth guard for the exception cause chain (cycle-safe). */
  private static readonly MAX_CAUSE_DEPTH = 10;

  constructor(options: NormalizerOptions = {}) {
    this.redact = new Set(options.redact ?? []);
    this.redaction = options.redaction ?? '[recacted]';
  }

  /**
   * Normalize a whole bag into a JSON-safe object, redacting configured
   * secret keys and leaving the rest through {@link normalizeValue}.
   */
  normalize(bag: Record<string, any> | undefined): Record<string, any> {
    const seen = new WeakSet<object>();
    const output: Record<string, any> = {};

    for (const [key, value] of Object.entries(bag ?? {})) {
      output[key] = this.redact.has(key) ? this.redaction : this.normalizeValue(value, seen);
    }

    return output;
  }

  /**
   * The timestamp as the record carries it, ISO-8601. Subclasses that accept a
   * `dateFormat` render this themselves; this is the raw input.
   */
  protected timestamp(record: LogRecord): string {
    return record.time.toISOString();
  }

  /**
   * Recursively normalize one value. Errors expand to their structured form;
   * objects/arrays recurse with a cycle guard; primitives/Dates pass through.
   */
  protected normalizeValue(value: any, seen: WeakSet<object>): any {
    if (value === null || value === undefined) {
      return value ?? null;
    }

    if (typeof value === 'bigint') {
      return value.toString();
    }

    if (typeof value === 'function' || typeof value === 'symbol') {
      return String(value);
    }

    if (value instanceof Date) {
      return value.toISOString();
    }

    if (value instanceof Error) {
      return this.normalizeException(value, seen);
    }

    if (typeof value !== 'object') {
      return value;
    }

    if (seen.has(value)) {
      return '[Circular]';
    }

    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => this.normalizeValue(item, seen));
    }

    const result: Record<string, any> = {};

    for (const [key, item] of Object.entries(value)) {
      result[key] = this.redact.has(key) ? this.redaction : this.normalizeValue(item, seen);
    }

    return result;
  }

  /**
   * Expand an `Error` into { class, message, file, line, trace, previous } -
   * message, stack and the previous/cause chain the ticket calls for. `cause`
   * (ES2022) and a `previous` property both walk the chain, bounded so a
   * self-referencing cause graph cannot recurse forever.
   */
  protected normalizeException(error: Error, seen: WeakSet<object>, depth = 0): Record<string, any> {
    if (seen.has(error) || depth > NormalizerFormatter.MAX_CAUSE_DEPTH) {
      return { class: error.constructor.name, message: error.message };
    }

    seen.add(error);

    const normalized: Record<string, any> = {
      class: error.name || error.constructor.name,
      message: error.message,
    };

    const location = this.parseThrownAt(error.stack);

    if (location) {
      normalized.file = location.file;
      normalized.line = location.line;
    }

    if (error.stack) {
      normalized.trace = this.parseStack(error.stack);
    }

    const previous = this.causeOf(error);

    if (previous instanceof Error) {
      normalized.previous = this.normalizeException(previous, seen, depth + 1);
    }

    return normalized;
  }

  /**
   * The prior error in a chain: `cause` first (Node/ES2022), then a Monolog-style
   * `previous`, so exception history survives however it was attached.
   */
  private causeOf(error: Error): unknown {
    const anyError = error as any;

    return anyError.cause ?? anyError.previous;
  }

  /**
   * The throw site (file/line) from the first stack frame, when present.
   */
  private parseThrownAt(stack?: string): { file: string; line: number } | null {
    if (!stack) {
      return null;
    }

    const match = stack.match(/\(?([^\s()]+):\d+:\d+\)?/);

    if (!match) {
      return null;
    }

    const location = match[0].replace(/[()]/g, '');
    const parts = location.split(':');
    const line = Number(parts.pop());
    const file = parts.join(':');

    return Number.isFinite(line) ? { file, line } : null;
  }

  /**
   * Stack frames as an array of trimmed lines, dropping the header line that
   * repeats the message.
   */
  private parseStack(stack: string): string[] {
    return stack
      .split('\n')
      .map((frame) => frame.trim())
      .filter((frame) => frame.startsWith('at '));
  }
}
