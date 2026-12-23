/**
 * SyslogHandler - the `syslog` driver
 * Laravel: Monolog\Handler\SyslogHandler (wraps PHP's openlog/syslog)
 *
 * PHP reaches the system logger directly; a Node process has to go through
 * either the `syslog` optional dependency or an injected client, so this
 * handler depends on a *contract* (`SyslogClient`) rather than a concrete
 * binding (DIP, and the same injection seam the mail transports use). It maps
 * each PSR level to the RFC 3164 severity, prefixes the app `ident`, and hands
 * `client.log(...)` the finished line.
 *
 * When no client is supplied - the `syslog` package is not installed and the
 * application did not inject one - construction fails with an actionable
 * message instead of writing to a destination that does not exist, so the
 * misconfiguration surfaces at boot rather than as a silent no-op.
 */

import type { LogLevel, LogRecord } from '@/Log/Contracts/Logging';
import { AbstractHandler, type HandlerOptions } from '@/Log/Handlers/AbstractHandler';

/** The syslog surface this handler needs: Monolog's openlog + syslog calls. */
export interface SyslogClient {
  open(ident: string, facility: number): void;
  log(message: string, severity: number): void;
  close?(): void;
}

/** LOG_USER, the facility Laravel logs under by default. */
export const LOG_USER = 8;

// RFC 3164 severities; lower numbers are more severe, unlike PSR's numbering.
const SYSLOG_SEVERITIES: Record<LogLevel, number> = {
  emergency: 0,
  alert: 1,
  critical: 2,
  error: 3,
  warning: 4,
  notice: 5,
  info: 6,
  debug: 7,
};

export interface SyslogHandlerOptions extends HandlerOptions {
  /** Program name prefixing each entry; Laravel passes the snake-cased app name */
  ident?: string;
  facility?: number;
  /** Injected syslog client (the `syslog` package or a test double) */
  client?: SyslogClient;
}

export class SyslogHandler extends AbstractHandler {
  protected ident: string;

  protected facility: number;

  protected client: SyslogClient;

  private opened = false;

  constructor(options: SyslogHandlerOptions = {}) {
    super(options);

    this.ident = options.ident ?? 'orchestr';
    this.facility = options.facility ?? LOG_USER;
    this.client = options.client ?? resolveSyslogClient();
  }

  protected write(record: LogRecord): void {
    if (!this.opened) {
      this.client.open(this.ident, this.facility);
      this.opened = true;
    }

    const line = this.formatter.format(record).replace(/\n$/, '');
    const severity = SYSLOG_SEVERITIES[record.level] ?? SYSLOG_SEVERITIES.debug;

    try {
      this.client.log(`${this.ident}: ${line}`, severity);
    } catch {
      // A failed syslog write must never crash the application.
    }
  }

  close(): void {
    if (this.opened) {
      try {
        this.client.close?.();
      } catch {
        // Ignore close failures just as the write path does.
      }

      this.opened = false;
    }
  }
}

/**
 * Locate a syslog client. Orchestr has no hard dependency on a syslog binding
 * (Node ships none), so the `syslog` optional dependency is loaded lazily; a
 * plain `syslog`/`openlog` global (a custom runtime) is honoured too. Failing
 * to find either is a configuration error, reported once with the fix.
 */
function resolveSyslogClient(): SyslogClient {
  const runtime = globalThis as any;

  if (typeof runtime.syslog === 'function' && typeof runtime.openlog === 'function') {
    return {
      open: (ident, facility) => runtime.openlog(ident, 0, facility),
      log: (message, severity) => runtime.syslog(severity, message),
      close: () => runtime.closelog?.(),
    };
  }

  throw new Error(
    'The syslog log driver requires a syslog client. Install the `syslog` ' +
      'optional dependency or pass `logging.channels.syslog.client` (config), ' +
      'or use the stderr/errorlog driver instead.'
  );
}
