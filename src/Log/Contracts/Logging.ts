/**
 * Logging contracts
 *
 * The shared vocabulary between the three collaborating pieces of the
 * logging stack, kept deliberately split (SRP):
 *
 * - a `Logger` decides *what* gets logged (levels, context, thresholds),
 * - a `Formatter` decides *how* a record looks on the page,
 * - a `Handler` decides *where* the formatted line goes.
 */

/**
 * PSR-3 log levels, ordered from least to most severe.
 * Laravel: Monolog\Logger level constants / Psr\Log\LogLevel
 */
export type LogLevel = 'debug' | 'info' | 'notice' | 'warning' | 'error' | 'critical' | 'alert' | 'emergency';

/**
 * Uppercase level labels rendered in line output, e.g. `orchestr.ERROR:`.
 * Laravel: Monolog\Level::getName()
 */
export const LOG_LEVEL_NAMES: Record<LogLevel, string> = {
  debug: 'DEBUG',
  info: 'INFO',
  notice: 'NOTICE',
  warning: 'WARNING',
  error: 'ERROR',
  critical: 'CRITICAL',
  alert: 'ALERT',
  emergency: 'EMERGENCY',
};

/**
 * Severity weights (Monolog's numbering) used for threshold comparisons:
 * a message is only handled when its number is >= the channel's threshold.
 */
export const LOG_LEVELS: Record<LogLevel, number> = {
  debug: 100,
  info: 200,
  notice: 250,
  warning: 300,
  error: 400,
  critical: 500,
  alert: 550,
  emergency: 600,
};

/**
 * Resolve the numeric severity of a level name, tolerating config strings.
 */
export function levelNumber(level: LogLevel | string): number {
  return isLogLevel(level) ? LOG_LEVELS[level] : LOG_LEVELS.debug;
}

/**
 * Resolve the display name of a level, tolerating config strings; unknown
 * severities are upper-cased verbatim the way Monolog reports them.
 */
export function levelName(level: LogLevel | string): string {
  return isLogLevel(level) ? LOG_LEVEL_NAMES[level] : String(level).toUpperCase();
}

/**
 * Narrow an arbitrary config value onto a valid PSR-3 level name.
 */
export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && value in LOG_LEVELS;
}

/**
 * A single log entry, already interpolated, handed to a handler for output.
 * Laravel: Monolog\LogRecord
 */
export interface LogRecord {
  /** When the entry was created; daily rotation names files from this */
  time: Date;
  /** PSR-3 level name */
  level: LogLevel;
  /** Message with {placeholders} replaced from context */
  message: string;
  /** Structured data behind the message (logger context + call context) */
  context: Record<string, any>;
  /** Handler/processor data kept apart from user context (Monolog's `extra`) */
  extra?: Record<string, any>;
  /** Logger label rendered in the line, usually the application name */
  name: string;
  /** Configured channel key the record belongs to, e.g. 'daily' */
  channel: string;
}

/**
 * A record transformation applied between the logger and the handler - the
 * Monolog "processor" seam. Processors receive the finished record and return
 * the record that should be handled (returning the input unchanged is fine).
 * Either a plain function (Monolog's callable processors) or an object with a
 * `process` method (the ContextLogProcessor contract) can be installed.
 * Laravel: callable pushed via Monolog\Logger::pushProcessor
 */
export type LogProcessorFunction = (record: LogRecord) => LogRecord;

export interface LogProcessorObject {
  process(record: LogRecord): LogRecord;
}

export type LogProcessor = LogProcessorFunction | LogProcessorObject;

/**
 * Where formatted log lines go: files, stderr, nowhere, or other handlers.
 * Laravel: Monolog\Handler\HandlerInterface
 *
 * `handle` and `close` are the only required members so plain record sinks
 * (the ones tests build inline) keep satisfying the contract. The optional
 * members model what Monolog's AbstractHandler/HandlerStack adds: a threshold
 * (`isHandling`), a presentation (`getFormatter`/`setFormatter`) and, for the
 * composite drivers, the nested handlers a group is built from.
 */
export interface Handler {
  /**
   * Output (or delegate) a record. Implementations apply no level logic;
   * thresholds are the Logger's job unless the handler declares its own
   * `isHandling` (drivers do, so stack members keep independent levels).
   */
  handle(record: LogRecord): void;

  /**
   * Flush/release any resources the handler holds. Safe to call twice.
   */
  close(): void;

  /**
   * Whether this handler accepts the record's severity. Absent means the
   * handler takes everything the logger forwards to it.
   */
  isHandling?(record: LogRecord): boolean;

  /**
   * The formatter deciding how a record looks on the page, when the handler
   * owns one (file/stderr/slack drivers do; composites delegate to members).
   */
  getFormatter?(): Formatter;

  /**
   * Swap the presentation in place; the manager calls this while preparing a
   * driver from configuration.
   */
  setFormatter?(formatter: Formatter): void;

  /**
   * Nested handlers for composite drivers (stack, what-failure-group).
   */
  getHandlers?(): Handler[];
}

/**
 * How a record becomes text. Handlers consult one formatter, and swapping
 * the presentation never touches a handler or the logger (SRP/OCP).
 * Laravel: Monolog\Formatter\FormatterInterface
 */
export interface Formatter {
  /**
   * Render a record as a single line, including the trailing newline.
   */
  format(record: LogRecord): string;
}
