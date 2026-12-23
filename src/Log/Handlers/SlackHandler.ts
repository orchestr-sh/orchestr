/**
 * SlackHandler - the `slack` driver
 * Laravel: Monolog\Handler\SlackWebhookHandler
 *
 * Posts each record's Slack payload to an incoming-webhook URL through the
 * injectable HTTP boundary. Like every handler it never lets a logging failure
 * reach the application: a non-2xx or a thrown request is captured on
 * `lastError` rather than surfacing, and (unless `ignoreExceptions` is false)
 * the record is simply not delivered when Slack is down.
 *
 * The webhook is required - construction fails with an actionable message when
 * it is missing, so a half-configured channel reports at boot instead of
 * silently dropping everything (matching how the credential mail transports
 * fail at resolution, not at send).
 */

import type { LogRecord } from '@/Log/Contracts/Logging';
import { SlackFormatter } from '@/Log/Formatters/SlackFormatter';
import { AbstractHandler, type HandlerOptions } from '@/Log/Handlers/AbstractHandler';
import { fetchLogHttp, type LogHttpClient } from '@/Log/Handlers/LogHttpClient';

export interface SlackHandlerOptions extends HandlerOptions {
  /** Incoming webhook URL (config `logging.channels.slack.url`) */
  url?: string;
  /** Injected HTTP client; the container's `http` binding or a test stub */
  client?: LogHttpClient;
  /** Report (never throw) delivery failures here */
  onError?: (error: Error, record: LogRecord) => void;
  /** Let a failed POST propagate instead of being swallowed; default false */
  ignoreExceptions?: boolean;
}

export class SlackHandler extends AbstractHandler {
  protected url: string;

  protected http: LogHttpClient;

  protected onError?: (error: Error, record: LogRecord) => void;

  protected ignoreExceptions: boolean;

  /** The most recent delivery failure, kept for inspection instead of throwing */
  public lastError: Error | null = null;

  constructor(options: SlackHandlerOptions = {}) {
    super(options);

    if (!options.url) {
      throw new Error(
        'The slack log driver requires a webhook URL (config: logging.channels.slack.url) ' +
          'or an injected HTTP client with a configured target.'
      );
    }

    this.url = options.url;
    this.http = options.client ?? fetchLogHttp();
    this.onError = options.onError;
    this.ignoreExceptions = options.ignoreExceptions ?? true;
  }

  protected write(record: LogRecord): void {
    // The formatter is a SlackFormatter when built by the manager; a plain
    // formatter still yields the record as text, wrapped so the webhook accepts it.
    const payload =
      this.formatter instanceof SlackFormatter
        ? this.formatter.payload(record)
        : { text: this.formatter.format(record).trim() };

    const request = this.http.withHeaders({ 'Content-Type': 'application/json' }).post(this.url, payload);

    const deliver = (): Promise<void> =>
      request
        .then((response) => {
          if (!response.successful()) {
            const error = new Error(`Slack webhook responded with status ${response.status()}`);
            this.lastError = error;
            this.onError?.(error, record);
          }
        })
        .catch((error: Error) => {
          this.lastError = error;
          this.onError?.(error, record);

          if (!this.ignoreExceptions) {
            throw error;
          }
        });

    // Logging is fire-and-forget: a synchronous handler must not block on, nor
    // reject because of, a network call.
    void deliver();
  }
}
