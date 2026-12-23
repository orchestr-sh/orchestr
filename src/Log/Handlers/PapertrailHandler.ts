/**
 * PapertrailHandler - the `papertrail` driver
 * Laravel: Monolog\Handler\SyslogUdpHandler pointed at Papertrail
 *
 * Papertrail ingests syslog-framed lines over a TCP (or TLS) socket, so this
 * handler is the syslog *format* (an RFC 3164 PRI header + the ident) written
 * to a *socket* destination rather than the local syslog daemon. The socket is
 * injected (`connection`) so tests capture the boundary with a fake and so an
 * app can supply a TLS socket; without a destination there is nowhere to send,
 * so construction fails clearly rather than quietly dropping every record.
 *
 * Every write is guarded: a broken pipe never propagates to the application, it
 * is recorded on `lastError`.
 */

import { connect } from 'node:net';
import type { LogRecord } from '@/Log/Contracts/Logging';
import { levelNumber } from '@/Log/Contracts/Logging';
import { AbstractHandler, type HandlerOptions } from '@/Log/Handlers/AbstractHandler';
import { LOG_USER } from '@/Log/Handlers/SyslogHandler';

/** The write seam: a Node `net`/`tls` Socket, or a test recording stream. */
export interface PapertrailConnection {
  write(data: string): unknown;
  end?(): unknown;
  destroy?(): unknown;
}

export interface PapertrailHandlerOptions extends HandlerOptions {
  /** `host:port` Papertrail endpoint (config `logging.channels.papertrail.url`) */
  url?: string;
  host?: string;
  port?: number;
  /** Injected socket; a test fake records writes without a network */
  connection?: PapertrailConnection;
  ident?: string;
  facility?: number;
  onError?: (error: Error, record: LogRecord) => void;
}

export class PapertrailHandler extends AbstractHandler {
  protected host?: string;

  protected port?: number;

  protected connection?: PapertrailConnection;

  /** Whether the caller injected (and therefore owns) the socket */
  protected ownsConnection: boolean;

  protected ident: string;

  protected facility: number;

  protected onError?: (error: Error, record: LogRecord) => void;

  public lastError: Error | null = null;

  constructor(options: PapertrailHandlerOptions = {}) {
    super(options);

    const parsed = options.url ? parseEndpoint(options.url) : null;
    this.host = options.host ?? parsed?.host;
    this.port = options.port ?? parsed?.port;
    this.connection = options.connection;
    this.ownsConnection = options.connection === undefined;
    this.ident = options.ident ?? 'orchestr';
    this.facility = options.facility ?? LOG_USER;
    this.onError = options.onError;

    if (!this.connection && (!this.host || !this.port)) {
      throw new Error(
        'The papertrail log driver requires an endpoint ' +
          '(config: logging.channels.papertrail.url, e.g. logs.papertrailapp.com:12345) ' +
          'or an injected connection.'
      );
    }
  }

  protected write(record: LogRecord): void {
    // RFC 3164 PRI: facility * 8 + severity (inverted, most severe = 0).
    const severity = 7 - Math.min(7, Math.floor((levelNumber(record.level) - 100) / 75));
    const line = this.formatter.format(record).replace(/\n$/, '');
    const framed = `<${this.facility * 8 + severity}>${this.ident}: ${line}`;

    try {
      this.target().write(framed);
    } catch (error) {
      this.lastError = error as Error;
      this.onError?.(this.lastError, record);
    }
  }

  /**
   * Lazily open a TCP connection when no injected socket was provided. Node's
   * `net` is a core module, so this path needs no dependency; a test injects
   * `connection` and never reaches it.
   */
  private target(): PapertrailConnection {
    if (this.connection) {
      return this.connection;
    }

    this.connection = connect(this.port as number, this.host as string) as unknown as PapertrailConnection;

    return this.connection;
  }

  /**
   * Release the socket only when this handler opened it: an injected connection
   * belongs to the caller, who manages its lifecycle.
   */
  close(): void {
    if (!this.connection || !this.ownsConnection) {
      return;
    }

    try {
      this.connection.end?.();
      this.connection.destroy?.();
    } catch {
      // Closing a dead socket is not an application error.
    }

    this.connection = undefined;
  }
}

function parseEndpoint(url: string): { host: string; port?: number } | null {
  const withoutScheme = url.replace(/^[a-z]+:\/\//, '');
  const [host, port] = withoutScheme.split(':');

  if (!host) {
    return null;
  }

  return { host, port: port ? Number(port) : undefined };
}
