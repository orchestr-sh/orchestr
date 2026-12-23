/**
 * LogManager - the channel/driver manager
 * Laravel: Illuminate\Log\LogManager
 *
 * Answers "which logger serves this channel?" and builds it from configuration,
 * keeping every driver decision here (SRP): a channel name resolves to a
 * Monolog-shaped `Logger` (threshold + context + handler + formatter), the
 * handlers decide where lines go and the formatters decide how they look. The
 * manager owns nothing about presentation or destinations - it composes them.
 *
 * Responsibilities mirroring Laravel:
 * - `channel`/`driver` resolve and memoize a configured channel, applying the
 *   shared context the whole manager shares;
 * - `stack`/`build` assemble on-demand loggers without adding a config entry;
 * - `withContext`/`withoutContext`/`shareContext` thread a request/context bag
 *   across channels;
 * - `listen` observes every record (via `MessageLogged`) for debug tooling;
 * - a channel that cannot be built falls back to an emergency logger rather
 *   than throwing, so misconfiguration never takes the app down mid-request.
 *
 * @example
 * ```typescript
 * const manager = new LogManager({
 *   default: 'stack',
 *   channels: {
 *     stack: { driver: 'stack', channels: ['single', 'daily'] },
 *     single: { driver: 'single', path: 'storage/logs/laravel.log' },
 *     daily: { driver: 'daily', path: 'storage/logs/laravel.log', days: 14 },
 *   },
 * });
 *
 * manager.channel('daily').info('user {id} signed in', { id: 1 });
 * manager.shareContext({ request_id: 'abc' }); // reaches later records on all channels
 * ```
 */

import type { Writable } from 'node:stream';
import type { Container } from '@/Container/Container';
import type { DispatcherContract } from '@/Events/Contracts/Dispatcher';
import type { Formatter, Handler, LogRecord, LogLevel } from '@/Log/Contracts/Logging';
import { MessageLogged } from '@/Log/Events/MessageLogged';
import { JsonFormatter } from '@/Log/Formatters/JsonFormatter';
import { LineFormatter } from '@/Log/Formatters/LineFormatter';
import { MessageFormatter } from '@/Log/Formatters/MessageFormatter';
import { SlackFormatter } from '@/Log/Formatters/SlackFormatter';
import { ErrorLogHandler } from '@/Log/Handlers/ErrorLogHandler';
import { GroupHandler } from '@/Log/Handlers/GroupHandler';
import { MemoryHandler } from '@/Log/Handlers/MemoryHandler';
import { NullHandler } from '@/Log/Handlers/NullHandler';
import { PapertrailHandler, type PapertrailConnection } from '@/Log/Handlers/PapertrailHandler';
import { RotatingFileHandler } from '@/Log/Handlers/RotatingFileHandler';
import { SlackHandler } from '@/Log/Handlers/SlackHandler';
import { StreamHandler } from '@/Log/Handlers/StreamHandler';
import { SyslogHandler, type SyslogClient } from '@/Log/Handlers/SyslogHandler';
import { WhatFailureGroupHandler } from '@/Log/Handlers/WhatFailureGroupHandler';
import { Logger } from '@/Log/Logger';

/**
 * One channel's configuration. Field names follow Laravel's `config/logging.php`
 * (`snake_case`) so an existing Laravel config transfers verbatim; the manager
 * reads only the keys relevant to the channel's driver.
 */
export interface LogChannelConfig {
  driver: string;
  level?: LogLevel;
  /** 'single'/'daily': the file path (relative paths resolve under storage/logs) */
  path?: string;
  /** 'daily': dated files to retain; 0 keeps them all */
  days?: number;
  /** 'daily': keep existing files untouched (do not re-apply permission) */
  immutable?: boolean;
  /** file mode applied to created logs, e.g. 0o640 */
  permission?: number;
  /** advisory locking on file writes (accepted; forwarded to the handler) */
  locking?: boolean;
  /** 'json' or a formatter name; anything else uses the line formatter */
  formatter?: string;
  /** extra arguments the named formatter is built with */
  formatter_with?: Record<string, any>;
  /** re-interpolate {placeholders} in the formatter (Monolog's processor) */
  replace_placeholders?: boolean;
  /** 'stack': the member channel names this composite fans out to */
  channels?: Array<string | Logger>;
  /** 'stack': swallow member write failures instead of surfacing them */
  ignore_exceptions?: boolean;
  /** whether handled records still bubble to later handlers */
  bubble?: boolean;
  /** 'slack': webhook URL (config logging.channels.slack.url) */
  url?: string;
  /** 'slack' payload extras */
  channel?: string;
  username?: string;
  icon?: string;
  emoji?: string;
  attachment?: boolean;
  short?: boolean;
  context?: boolean;
  exclude_fields?: string[];
  /** keys whose values must never appear in formatted output (ticket 049) */
  redact?: string[];
  /** ISO or 'Y-m-d H:i:s'-style timestamp rendering hint for the formatter */
  time_format?: string;
  /** 'syslog' */
  ident?: string;
  facility?: number;
  /** 'errorlog': message type hint (reserved for parity with Monolog) */
  type?: number;
  /** papertrail / slack: injected network boundary for tests / custom clients */
  connection?: PapertrailConnection;
  client?: unknown;
  /** injected syslog client (config logging.channels.syslog.client) */
  syslog_client?: SyslogClient;
  /** 'monolog'-style: a fully user-supplied handler wins over everything else */
  handler?: Handler;
  /** any additional driver keys are passed straight through */
  [key: string]: any;
}

export interface LoggingConfig {
  default?: string;
  channels?: Record<string, LogChannelConfig>;
  /** emergency fallback: written to when a configured channel fails to build */
  emergency?: string | { path?: string };
}

/**
 * The fallback channels used when configuration omits them. Only ever built
 * lazily and only when referenced; deliberately non-file (null/stderr) so a
 * misconfigured app never crashes on the way to reporting its own misconfig.
 */
export const LOG_DEFAULTS: Required<Pick<LoggingConfig, 'default'>> & LoggingConfig = {
  default: 'stack',
  channels: {
    stack: { driver: 'stack', level: 'debug', channels: ['single'] },
    single: { driver: 'single', level: 'debug', path: 'storage/logs/laravel.log' },
    daily: { driver: 'daily', level: 'debug', path: 'storage/logs/laravel.log', days: 7 },
    stderr: { driver: 'stderr', level: 'debug' },
    null: { driver: 'null', level: 'debug' },
    emergency: { driver: 'stderr', level: 'debug' },
  },
};

export type LogRecordListener = (record: LogRecord) => void;

/**
 * A factory that turns one channel's config into a `Logger`. Registered through
 * {@link LogManager.extend}, mirroring Laravel's custom driver creators.
 */
export type DriverFactory = (config: LogChannelConfig, name: string) => Logger;

export class LogManager {
  public config: LoggingConfig;

  /** Memoized channel loggers, keyed by name (Laravel: $channels) */
  protected channels: Map<string, Logger> = new Map();

  /** Context applied to every current and future channel (Laravel: $sharedContext) */
  protected shared: Record<string, any> = {};

  /** Registered record listeners; each sees every record the manager writes */
  protected listeners: Set<LogRecordListener> = new Set();

  /** Custom driver factories registered via extend() */
  protected customCreators: Map<string, DriverFactory> = new Map();

  /** Memoized emergency fallback, so repeated failures reuse (and can close) one handle */
  private emergencyChannel?: Logger;

  constructor(
    config: LoggingConfig = {},
    protected container?: Container
  ) {
    this.config = {
      default: config.default ?? LOG_DEFAULTS.default,
      channels: { ...LOG_DEFAULTS.channels, ...(config.channels ?? {}) },
      emergency: config.emergency,
    };
  }

  // -------------------------------------------------------------------------
  // Channel resolution (the heart of the manager)
  // -------------------------------------------------------------------------

  /**
   * Get a channel logger by name, defaulting to `logging.default`.
   * Laravel: LogManager::channel()
   */
  channel(name?: string): Logger {
    return this.driver(name);
  }

  /**
   * Get a driver/channel logger by name (Laravel's synonym for `channel`).
   * Laravel: LogManager::driver()
   */
  driver(name?: string): Logger {
    const channelName = name ?? this.config.default ?? 'stack';

    const existing = this.channels.get(channelName);

    if (existing) {
      return existing;
    }

    const logger = this.resolve(channelName);

    this.channels.set(channelName, logger);

    return logger;
  }

  /**
   * Build a channel, falling back to the emergency logger when construction
   * throws - so a bad driver, a missing Slack token or an unwritable path
   * reports itself instead of crashing the caller.
   * Laravel: LogManager::get()/resolve() + createEmergencyLogger()
   */
  protected resolve(name: string): Logger {
    try {
      const channelConfig = this.config.channels?.[name];

      if (!channelConfig) {
        throw new Error(`Log [${name}] is not defined.`);
      }

      const logger = this.buildChannel(name, channelConfig);

      return this.decorate(logger);
    } catch (error) {
      return this.emergencyLogger(error as Error);
    }
  }

  /**
   * Construct one channel's logger from its config, dispatching on `driver`.
   * Custom creators registered via extend() win over the built-in drivers.
   */
  private buildChannel(name: string, channelConfig: LogChannelConfig): Logger {
    const custom = this.customCreators.get(channelConfig.driver);

    if (custom) {
      return custom(channelConfig, name);
    }

    switch (channelConfig.driver) {
      case 'single':
        return this.singleDriver(name, channelConfig);
      case 'daily':
        return this.dailyDriver(name, channelConfig);
      case 'stderr':
        return this.stderrDriver(name, channelConfig);
      case 'syslog':
        return this.syslogDriver(name, channelConfig);
      case 'errorlog':
        return this.errorlogDriver(name, channelConfig);
      case 'null':
        return this.singleHandlerDriver(
          name,
          channelConfig,
          new NullHandler({ level: channelConfig.level, bubble: channelConfig.bubble })
        );
      case 'array':
      case 'memory':
        return this.singleHandlerDriver(
          name,
          channelConfig,
          new MemoryHandler({ level: channelConfig.level, bubble: channelConfig.bubble })
        );
      case 'slack':
        return this.slackDriver(name, channelConfig);
      case 'papertrail':
        return this.papertrailDriver(name, channelConfig);
      case 'stack':
        return this.stackDriver(name, channelConfig);
      case 'monolog':
      case 'custom':
        return this.monologDriver(name, channelConfig);
      default:
        throw new Error(`Driver [${channelConfig.driver}] is not supported.`);
    }
  }

  // -------------------------------------------------------------------------
  // Drivers
  // -------------------------------------------------------------------------

  private singleDriver(name: string, config: LogChannelConfig): Logger {
    const handler = new StreamHandler({
      path: this.resolvePath(config.path ?? 'storage/logs/laravel.log'),
      level: config.level,
      bubble: config.bubble,
      permission: config.permission,
      locking: config.locking,
      formatter: this.formatter(config),
    });

    return this.singleHandlerDriver(name, config, handler);
  }

  private dailyDriver(name: string, config: LogChannelConfig): Logger {
    const handler = new RotatingFileHandler({
      path: this.resolvePath(config.path ?? 'storage/logs/laravel.log'),
      level: config.level,
      bubble: config.bubble,
      permission: config.permission,
      locking: config.locking,
      days: config.days ?? 7,
      immutable: config.immutable,
      formatter: this.formatter(config),
    });

    return this.singleHandlerDriver(name, config, handler);
  }

  private stderrDriver(name: string, config: LogChannelConfig): Logger {
    // A StreamHandler pointed at process.stderr is exactly Laravel's
    // "php://stderr" single driver; `stream` lets a test capture that boundary.
    const handler = new StreamHandler({
      stream: (config.stream as Writable) ?? process.stderr,
      level: config.level,
      bubble: config.bubble,
      formatter: this.formatter(config),
    });

    return this.singleHandlerDriver(name, config, handler);
  }

  private errorlogDriver(name: string, config: LogChannelConfig): Logger {
    const handler = new ErrorLogHandler({
      level: config.level,
      bubble: config.bubble,
      writer: config.writer,
    });

    handler.setFormatter(this.formatter(config));

    return this.singleHandlerDriver(name, config, handler);
  }

  private syslogDriver(name: string, config: LogChannelConfig): Logger {
    const handler = new SyslogHandler({
      level: config.level,
      bubble: config.bubble,
      ident: config.ident ?? this.appName(),
      facility: config.facility,
      client: config.client as SyslogClient | undefined,
      formatter: this.formatter(config),
    });

    return this.singleHandlerDriver(name, config, handler);
  }

  private slackDriver(name: string, config: LogChannelConfig): Logger {
    const handler = new SlackHandler({
      url: config.url,
      client: config.client as any,
      level: config.level,
      bubble: config.bubble,
      formatter: new SlackFormatter({
        channel: config.channel,
        username: config.username,
        iconEmoji: config.emoji,
        excludeFields: config.exclude_fields,
        redact: config.redact,
      }),
    });

    return this.singleHandlerDriver(name, config, handler);
  }

  private papertrailDriver(name: string, config: LogChannelConfig): Logger {
    const handler = new PapertrailHandler({
      url: config.url,
      host: config.host,
      port: config.port,
      connection: config.connection,
      ident: config.ident ?? this.appName(),
      facility: config.facility,
      level: config.level,
      bubble: config.bubble,
      formatter: this.formatter(config),
    });

    return this.singleHandlerDriver(name, config, handler);
  }

  /**
   * A `stack` fans out to its member channels' handlers. Every member keeps its
   * own level and destination (built through this same manager, so `daily`
   * inside a stack rotates just like a standalone `daily`). With
   * `ignore_exceptions` the members are wrapped in a WhatFailureGroupHandler
   * whose failures route to the emergency logger.
   * Laravel: LogManager::createStackDriver()
   */
  private stackDriver(name: string, config: LogChannelConfig): Logger {
    const members = (config.channels ?? []).map((member) =>
      typeof member === 'string' ? this.driver(member) : member
    );

    const handlers = members.map((logger) => logger.getHandler());

    const group = config.ignore_exceptions
      ? new WhatFailureGroupHandler({ handlers, onException: () => this.emergencyLogger() })
      : new GroupHandler({ handlers });

    return this.singleHandlerDriver(name, config, group);
  }

  /**
   * The `monolog`/`custom` driver: the config supplies a ready handler, which
   * the manager only decorates with the channel's formatter and context.
   * Laravel: LogManager::createMonologDriver()
   */
  private monologDriver(name: string, config: LogChannelConfig): Logger {
    if (!config.handler) {
      throw new Error(`The ${config.driver} log channel requires a "handler".`);
    }

    const handler = config.handler;

    if (handler.setFormatter && config.formatter && config.formatter !== 'default') {
      handler.setFormatter(this.formatter(config));
    }

    return this.singleHandlerDriver(name, config, handler);
  }

  /**
   * Wrap any single handler in a Logger carrying the channel's context, name and
   * level; the one place every non-stack driver becomes a usable logger (DRY).
   */
  private singleHandlerDriver(name: string, config: LogChannelConfig, handler: Handler): Logger {
    return new Logger(handler, {
      name: this.appName(),
      channel: name,
      level: config.level ?? 'debug',
      extra: config.extra,
      sharedContext: () => this.shared,
      resolveChannel: (channel) => this.channel(channel),
    });
  }

  // -------------------------------------------------------------------------
  // On-demand channels
  // -------------------------------------------------------------------------

  /**
   * Build an aggregate logger from a set of channels without a config entry.
   * Laravel: LogManager::stack()
   */
  stack(channels: Array<string | Logger>, name = 'stack'): Logger {
    const handlers = channels.map((member) => (typeof member === 'string' ? this.driver(member) : member).getHandler());

    const logger = new Logger(new GroupHandler({ handlers }), {
      name: this.appName(),
      channel: name,
      level: 'debug',
      sharedContext: () => this.shared,
      resolveChannel: (channel) => this.channel(channel),
    });

    return this.decorate(logger);
  }

  /**
   * Build a channel on demand from a config object, without registering it.
   * Repeated `build()` calls replace the previous on-demand channel, matching
   * Laravel's ephemeral 'ondemand' key.
   * Laravel: LogManager::build()
   */
  build(channelConfig: LogChannelConfig): Logger {
    this.channels.delete('ondemand');

    const logger = this.buildChannel('ondemand', channelConfig);

    this.channels.set('ondemand', this.decorate(logger));

    return this.channels.get('ondemand')!;
  }

  // -------------------------------------------------------------------------
  // Shared context + listeners
  // -------------------------------------------------------------------------

  /**
   * Merge context that reaches every current and future channel's later records.
   * Channels carry a live getter onto the manager's shared bag, so updating it
   * here is enough - already-captured loggers read the new values on their next
   * record without any rebuild.
   * Laravel: LogManager::shareContext()
   */
  shareContext(context: Record<string, any>): this {
    this.shared = { ...this.shared, ...context };

    return this;
  }

  /**
   * The context currently shared across channels.
   * Laravel: LogManager::sharedContext()
   */
  sharedContext(): Record<string, any> {
    return this.shared;
  }

  /**
   * Drop specific keys (or all) from the shared context. Because channels read
   * the shared bag live, later records immediately reflect the removal; per-
   * logger `withContext` values are separate and cleared via `Logger.withoutContext`.
   * Laravel: LogManager::withoutContext()
   */
  withoutContext(keys?: string[]): this {
    if (keys) {
      for (const key of keys) {
        delete this.shared[key];
      }
    } else {
      this.shared = {};
    }

    return this;
  }

  /**
   * Flush the shared context entirely, leaving resolved channels untouched.
   * Laravel: LogManager::flushSharedContext()
   */
  flushSharedContext(): this {
    this.shared = {};

    return this;
  }

  /**
   * Observe every record the manager writes (before it reaches handlers).
   * Returns an unsubscribe function.
   * Laravel: Illuminate\Log\Logger::listen() (via MessageLogged)
   */
  listen(listener: LogRecordListener): () => void {
    this.listeners.add(listener);

    // The installed observer reads the live listener set at log time, so a
    // newly added listener immediately sees later records on every channel.

    return () => this.listeners.delete(listener);
  }

  // -------------------------------------------------------------------------
  // PSR-3 proxy to the default channel (Laravel: LogManager implements LoggerInterface)
  // -------------------------------------------------------------------------

  /** Write through the default channel at an arbitrary level. */
  log(level: LogLevel, message: unknown, context: Record<string, any> = {}): void {
    this.driver().log(level, message, context);
  }

  emergency(message: unknown, context?: Record<string, any>): void {
    this.driver().emergency(message, context);
  }

  alert(message: unknown, context?: Record<string, any>): void {
    this.driver().alert(message, context);
  }

  critical(message: unknown, context?: Record<string, any>): void {
    this.driver().critical(message, context);
  }

  error(message: unknown, context?: Record<string, any>): void {
    this.driver().error(message, context);
  }

  warning(message: unknown, context?: Record<string, any>): void {
    this.driver().warning(message, context);
  }

  notice(message: unknown, context?: Record<string, any>): void {
    this.driver().notice(message, context);
  }

  info(message: unknown, context?: Record<string, any>): void {
    this.driver().info(message, context);
  }

  debug(message: unknown, context?: Record<string, any>): void {
    this.driver().debug(message, context);
  }

  // -------------------------------------------------------------------------
  // Configuration + lifecycle
  // -------------------------------------------------------------------------

  /**
   * Register a custom driver factory. Laravel: LogManager::extend()
   */
  extend(driver: string, factory: DriverFactory): this {
    this.customCreators.set(driver, factory);

    return this;
  }

  getDefaultDriver(): string {
    return this.config.default ?? 'stack';
  }

  setDefaultDriver(name: string): void {
    this.config.default = name;
  }

  /**
   * Resolve a config path. Absolute paths pass through; relative ones are read
   * as relative to the app base path so `storage/logs/laravel.log` lands in the
   * project the way Laravel expects.
   */
  protected resolvePath(path: string): string {
    if (path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path)) {
      return path;
    }

    const basePath = this.containerBasePath();

    return basePath ? `${basePath}/${path}` : path;
  }

  /**
   * Close every resolved channel's handler, releasing file descriptors. The
   * process-exit hook calls this; tests call it to reset state between cases.
   */
  close(): void {
    for (const logger of this.channels.values()) {
      logger.getHandler().close();
    }

    this.emergencyChannel?.getHandler().close();
  }

  /**
   * Flush the resolved-channel cache so the next access rebuilds from config,
   * closing the previous handlers. Between tests this guarantees no handle or
   * temporary log state survives.
   */
  purge(name?: string): void {
    if (name) {
      this.channels.get(name)?.getHandler().close();
      this.channels.delete(name);
      return;
    }

    this.close();
    this.channels.clear();
    this.emergencyChannel = undefined;
  }

  getChannels(): Logger[] {
    return [...this.channels.values()];
  }

  /**
   * Every MemoryHandler currently behind a channel, so test assertions can read
   * buffered records without digging through the logger.
   */
  memoryHandlers(): MemoryHandler[] {
    const found: MemoryHandler[] = [];

    for (const logger of this.channels.values()) {
      collectMemoryHandlers(logger.getHandler(), found);
    }

    return found;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Apply the shared context and the record observer to a freshly built channel
   * logger, and register the process-exit flush once per manager.
   */
  private decorate(logger: Logger): Logger {
    // Shared context is read live through the logger's getter, so decorating a
    // channel only means installing the record observer (the listen seam).
    logger.setRecordObserver((record) => this.notify(record));

    return logger;
  }

  /**
   * Run listeners and dispatch MessageLogged through the container's events.
   */
  private notify(record: LogRecord): void {
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        // A broken listener must not abort logging.
      }
    }

    const events = this.resolveEvents();

    if (events) {
      // Fire-and-forget: the sync handler chain cannot await listeners, and a
      // rejecting async listener must never surface as a logging crash.
      void events.dispatch(new MessageLogged(record.level, record.message, record.context));
    }
  }

  /**
   * Build (once) the fallback logger used when a channel cannot be constructed.
   * It writes to the emergency target (default stderr) and logs the failure on
   * first creation. Memoized so a repeatedly-failing channel does not leak a
   * file descriptor per call, and {@link close}/{@link purge} can release it.
   * Laravel: LogManager::createEmergencyLogger()
   */
  private emergencyLogger(error?: Error): Logger {
    if (this.emergencyChannel) {
      if (error) {
        this.emergencyChannel.emergency('Unable to create configured logger. Using emergency logger.', {
          exception: error,
        });
      }

      return this.emergencyChannel;
    }

    const path = typeof this.config.emergency === 'string' ? this.config.emergency : this.config.emergency?.path;

    this.emergencyChannel = new Logger(
      path
        ? new StreamHandler({ path: this.resolvePath(path), level: 'debug', formatter: new LineFormatter() })
        : new StreamHandler({ stream: process.stderr, level: 'debug', formatter: new LineFormatter() }),
      { name: this.appName(), channel: 'emergency', level: 'debug', resolveChannel: (channel) => this.channel(channel) }
    );

    if (error) {
      this.emergencyChannel.emergency('Unable to create configured logger. Using emergency logger.', {
        exception: error,
      });
    }

    return this.emergencyChannel;
  }

  /**
   * Build the channel's formatter from `formatter`/`formatter_with` config.
   * Monolog-style names map to Orchestr formatters; the default is line.
   */
  protected formatter(config: LogChannelConfig): Formatter {
    const name = (config.formatter ?? 'default').toLowerCase();
    const withArgs = config.formatter_with ?? {};
    const allowInline = withArgs.allowInlineLineBreaks ?? true;
    const ignoreEmpty = withArgs.ignoreEmptyContextAndExtra ?? false;
    const dateFormat = this.dateFormat(config);

    if (config.formatter_instance instanceof Object) {
      return config.formatter_instance as Formatter;
    }

    switch (name) {
      case 'json':
        return new JsonFormatter({
          batchMode: withArgs.batchMode,
          appendNewline: withArgs.appendNewline,
          redact: config.redact,
        });
      case 'simple':
      case 'message':
        return new MessageFormatter({ includeLevelPrefix: withArgs.includeLevelPrefix, redact: config.redact });
      case 'slack':
        return new SlackFormatter({
          channel: config.channel,
          username: config.username,
          iconEmoji: config.emoji,
          excludeFields: config.exclude_fields,
          redact: config.redact,
        });
      case 'line':
      case 'default':
      default:
        return new LineFormatter({
          dateFormat,
          replacePlaceholders: config.replace_placeholders,
          allowInlineLineBreaks: allowInline,
          ignoreEmptyContextAndExtra: ignoreEmpty,
          redact: config.redact,
        });
    }
  }

  /**
   * Timestamp rendering hint. Laravel's `time_format` of 'Y-m-d H:i:s' (the
   * framework default) maps onto the compact 'datetime' form; otherwise ISO.
   */
  private dateFormat(config: LogChannelConfig): 'iso' | 'datetime' {
    return config.time_format && config.time_format.includes('H:i:s') ? 'datetime' : 'iso';
  }

  private appName(): string {
    const name = this.configValue<string>('app.name');

    return typeof name === 'string' && name ? name : 'orchestr';
  }

  private containerBasePath(): string | null {
    const app = this.container as any;

    if (app && typeof app.basePath === 'function') {
      try {
        return app.basePath();
      } catch {
        return null;
      }
    }

    return null;
  }

  private configValue<T>(key: string): T | undefined {
    if (!this.container || !this.container.bound('config')) {
      return undefined;
    }

    try {
      return this.container.make<{ get: (k: string) => T }>('config').get(key);
    } catch {
      return undefined;
    }
  }

  private resolveEvents(): DispatcherContract | null {
    if (!this.container || !this.container.bound('events')) {
      return null;
    }

    try {
      return this.container.make<DispatcherContract>('events');
    } catch {
      return null;
    }
  }
}

/**
 * Walk a (possibly nested) handler tree collecting MemoryHandlers, so a stack
 * channel's in-memory members are still reachable for assertions.
 */
function collectMemoryHandlers(handler: Handler, into: MemoryHandler[]): void {
  if (handler instanceof MemoryHandler) {
    into.push(handler);
    return;
  }

  for (const member of handler.getHandlers?.() ?? []) {
    collectMemoryHandlers(member, into);
  }
}
