/**
 * Logger - the PSR-3 workhorse every channel is built around
 * Laravel: Illuminate\Log\Logger (Monolog wrapper); levels come from
 * Psr\Log\LoggerInterface
 *
 * A Logger answers "what gets logged": it applies the channel's level
 * threshold, interpolates {placeholders} from context (PSR-3), and hands a
 * finished LogRecord to its handler - the handler decides where the line
 * goes and the formatter decides how it looks (SRP). Loggers are cheap to
 * derive: withContext/withName/withChannel return new instances and never
 * mutate the original, so a per-service logger can be specialised without
 * touching the shared channel.
 *
 * @example
 * ```typescript
 * logger.info('user {id} signed in', { id: 1 });
 * const billing = logger.withName('billing').withContext({ tenant: 9 });
 * billing.error('charge failed', { exception });
 * ```
 */

import type { Handler, LogProcessor, LogRecord, LogLevel } from '@/Log/Contracts/Logging';
import { levelNumber } from '@/Log/Contracts/Logging';
import { interpolate, toMessage, toText } from '@/Log/Message';
import { applyConditionable, type ConditionableInstance } from '@/Support/Traits/Conditionable';

/**
 * Options accepted when building a Logger; every field has a sane default
 * so handlers can be driven directly in tests without a manager.
 */
export interface LoggerOptions {
  /** Minimum severity that reaches the handler; defaults to 'debug' */
  level?: LogLevel;
  /** Label rendered before the level, e.g. the application name */
  name?: string;
  /** Configured channel key this logger writes to */
  channel?: string;
  /** Context merged into every record and available to interpolation */
  context?: Record<string, any>;
  /** Extra data merged into every record (Monolog's `extra`, kept apart) */
  extra?: Record<string, any>;
  /**
   * A live shared-context source consulted at log time, so `shareContext`
   * reaches records written through already-captured loggers, not just new ones.
   * The single merge path lives in {@link Logger.log} (DRY).
   */
  sharedContext?: () => Record<string, any>;
  /** Resolves a sibling channel's logger; supplied by LogManager */
  resolveChannel?: (channel: string) => Logger;
  /** Observer notified with each finished record; supplied by LogManager */
  onRecord?: (record: LogRecord) => void;
}

const DEFAULT_NAME = 'orchestr';

export class Logger {
  /**
   * Processors run on every record every Logger writes, before the handler
   * sees them. Monolog attaches processors per channel; Orchestr builds
   * loggers ad hoc across subsystems (mail, broadcasts, per-channel clones),
   * so a contextual processor lives on the class to reach every record.
   * Laravel: Monolog Logger's per-channel processor stack
   */
  protected static processors: LogProcessor[] = [];

  protected handler: Handler;

  /** Threshold kept as the original name so derived clones round-trip it */
  protected level: LogLevel;

  protected threshold: number;

  protected name: string;

  protected channel: string;

  protected context: Record<string, any>;

  protected extra: Record<string, any>;

  protected sharedContext?: () => Record<string, any>;

  protected resolveChannel?: (channel: string) => Logger;

  protected onRecord?: (record: LogRecord) => void;

  constructor(handler: Handler, options: LoggerOptions = {}) {
    this.handler = handler;
    this.level = options.level ?? 'debug';
    this.threshold = levelNumber(this.level);
    this.name = options.name ?? DEFAULT_NAME;
    this.channel = options.channel ?? 'single';
    this.context = options.context ?? {};
    this.extra = options.extra ?? {};
    this.sharedContext = options.sharedContext;
    this.resolveChannel = options.resolveChannel;
    this.onRecord = options.onRecord;
  }

  /**
   * Log with an arbitrary PSR-3 level; the level methods below are the
   * usual entry points.
   * Laravel: Logger::log()
   */
  log(level: LogLevel, message: unknown, context: Record<string, any> = {}): void {
    if (!this.isEnabled(level)) {
      return;
    }

    // One merge path: shared (live) context, then this logger's own context,
    // then the call-site context wins over both.
    const merged = { ...(this.sharedContext?.() ?? {}), ...this.context, ...context };

    this.write({
      time: new Date(),
      level,
      message: Logger.interpolate(Logger.toMessage(message), merged),
      context: merged,
      extra: { ...this.extra },
      name: this.name,
      channel: this.channel,
    });
  }

  emergency(message: unknown, context?: Record<string, any>): void {
    this.log('emergency', message, context);
  }

  alert(message: unknown, context?: Record<string, any>): void {
    this.log('alert', message, context);
  }

  critical(message: unknown, context?: Record<string, any>): void {
    this.log('critical', message, context);
  }

  /**
   * PSR-3 error level. Named `error` like Monolog's logger; framework code
   * that also has an `error()` method calls this one through `log()`.
   */
  error(message: unknown, context?: Record<string, any>): void {
    this.log('error', message, context);
  }

  warning(message: unknown, context?: Record<string, any>): void {
    this.log('warning', message, context);
  }

  notice(message: unknown, context?: Record<string, any>): void {
    this.log('notice', message, context);
  }

  info(message: unknown, context?: Record<string, any>): void {
    this.log('info', message, context);
  }

  debug(message: unknown, context?: Record<string, any>): void {
    this.log('debug', message, context);
  }

  /**
   * Re-emit an already-built record through this logger's threshold. Stack
   * channels fan out by calling it on each child, so per-channel thresholds
   * still apply while interpolation happens exactly once (DRY).
   */
  handle(record: LogRecord): void {
    if (!this.isEnabled(record.level)) {
      return;
    }

    this.write(record);
  }

  /**
   * Determine whether a level clears this logger's threshold.
   * Laravel: Monolog threshold comparison
   */
  isEnabled(level: LogLevel | string): boolean {
    return levelNumber(level) >= this.threshold;
  }

  /**
   * Derive a logger carrying extra context; existing keys are overwritten,
   * the original logger is untouched.
   * Laravel: Monolog\Logger::withContext / Log::withContext
   */
  withContext(context: Record<string, any>): Logger {
    return this.clone({ context: { ...this.context, ...context } });
  }

  /**
   * Derive a logger with context removed - specific keys, or the whole bag when
   * no keys are given. The counterpart to {@link withContext}; the original
   * logger is untouched.
   * Laravel: Illuminate\Log\Logger::withoutContext
   */
  withoutContext(keys?: string[]): Logger {
    if (keys === undefined || keys === null) {
      return this.clone({ context: {} });
    }

    const drop = new Set(keys);
    const context: Record<string, any> = {};

    for (const [key, value] of Object.entries(this.context)) {
      if (!drop.has(key)) {
        context[key] = value;
      }
    }

    return this.clone({ context });
  }

  /**
   * Derive a logger carrying extra data (Monolog's `extra` bag, kept apart from
   * user context). Rendered by the formatters as `extra`.
   */
  withExtra(extra: Record<string, any>): Logger {
    return this.clone({ extra: { ...this.extra, ...extra } });
  }

  /**
   * Derive a logger rendering under a different label, e.g. the service the
   * lines belong to.
   * Laravel: Monolog\Logger::withName
   */
  withName(name: string): Logger {
    return this.clone({ name });
  }

  /**
   * Send to a different configured channel while keeping this logger's
   * name and context. Loggers built without a LogManager - plain `new
   * Logger(handler)` - have no sibling channels to switch to and say so.
   */
  withChannel(channel: string): Logger {
    if (!this.resolveChannel) {
      throw new Error(
        `Logger for channel [${this.channel}] cannot switch to [${channel}]: it was built without a channel resolver.`
      );
    }

    return this.resolveChannel(channel).withName(this.name).withContext(this.context).withExtra(this.extra);
  }

  /**
   * The configured extra data, for deriving loggers and inspection.
   */
  getExtra(): Record<string, any> {
    return this.extra;
  }

  /**
   * `when`/`unless` are installed at runtime by `applyConditionable`; these
   * declarations surface that trait's contract to the type checker (the same
   * pattern Uri uses).
   */
  declare when: ConditionableInstance['when'];
  declare unless: ConditionableInstance['unless'];

  /**
   * Access the underlying handler (where output goes).
   */
  getHandler(): Handler {
    return this.handler;
  }

  /**
   * Current level threshold name.
   */
  getLevel(): LogLevel {
    return this.level;
  }

  /**
   * Current logger label.
   */
  getName(): string {
    return this.name;
  }

  /**
   * Install (or replace) the record observer - the `listen` seam the LogManager
   * uses so every record the logger writes reaches its listeners and the
   * MessageLogged event. Passing null detaches the observer.
   */
  setRecordObserver(observer: ((record: LogRecord) => void) | null): void {
    this.onRecord = observer ?? undefined;
  }

  /**
   * The current channel key this logger writes to.
   */
  getChannelName(): string {
    return this.channel;
  }

  /**
   * The configured context, for deriving loggers and inspection.
   */
  getContext(): Record<string, any> {
    return this.context;
  }

  /**
   * Install a processor for every record every Logger writes. Registering a
   * processor object whose class already runs replaces the earlier one, so
   * repeated provider boots (or repeated application boots in one process)
   * cannot stack duplicates of the same transformation.
   */
  static addProcessor(processor: LogProcessor): void {
    const index = Logger.processors.findIndex((existing) => Logger.sameProcessor(existing, processor));

    if (index !== -1) {
      Logger.processors[index] = processor;
      return;
    }

    Logger.processors.push(processor);
  }

  /**
   * Remove a previously installed processor (identity, or same class for
   * object processors).
   */
  static removeProcessor(processor: LogProcessor): void {
    Logger.processors = Logger.processors.filter((existing) => !Logger.sameProcessor(existing, processor));
  }

  /**
   * Run a record through the processor stack, in registration order. Each
   * processor returns the record its successor sees; returning nothing leaves
   * the record untouched.
   */
  static applyProcessors(record: LogRecord): LogRecord {
    for (const processor of Logger.processors) {
      record = (typeof processor === 'function' ? processor(record) : processor.process(record)) ?? record;
    }

    return record;
  }

  /**
   * Identity for plain-function processors, class identity for object ones.
   */
  private static sameProcessor(a: LogProcessor, b: LogProcessor): boolean {
    if (a === b) {
      return true;
    }

    return typeof a === 'object' && typeof b === 'object' && a.constructor === b.constructor;
  }

  /**
   * Hand a finished record to the handler, notifying this logger's observer
   * (installed by LogManager for `listen`) first so a record is seen even when a
   * downstream handler drops it.
   */
  protected write(record: LogRecord): void {
    this.onRecord?.(record);

    this.handler.handle(Logger.applyProcessors(record));
  }

  /**
   * Build a sibling logger overriding the given options; anything not
   * overridden carries over - including the channel resolver and record
   * observer, so a derived logger stays wired to the manager that built it.
   */
  protected clone(overrides: Partial<LoggerOptions>): Logger {
    return new Logger(this.handler, {
      level: overrides.level ?? this.level,
      name: overrides.name ?? this.name,
      channel: overrides.channel ?? this.channel,
      context: overrides.context ?? this.context,
      extra: overrides.extra ?? this.extra,
      sharedContext: this.sharedContext,
      resolveChannel: this.resolveChannel,
      onRecord: this.onRecord,
    });
  }

  /**
   * PSR-3 interpolation. Delegates to the shared message pipeline so the logger
   * and the formatters interpolate `{placeholders}` identically (DRY).
   * Laravel: Psr\Log\LoggerInterface section 1.2
   */
  static interpolate(message: string, context: Record<string, any>): string {
    return interpolate(message, context);
  }

  /**
   * Normalise a PSR-3 message (string|Stringable) onto text; thrown Errors
   * render as their own message so `Log.error(exception)` stays readable.
   */
  static toMessage(message: unknown): string {
    return toMessage(message);
  }

  /**
   * Render any context value as text for placeholder substitution.
   */
  static toText(value: unknown): string {
    return toText(value);
  }
}

// `when`/`unless` (Conditionable), matching Illuminate\Log\Logger: a fluent
// way to specialise a logger only under a condition, e.g.
// `logger.when(app.isLocal()).withContext({ verbose: true })`.
applyConditionable(Logger);
