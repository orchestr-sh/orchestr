/**
 * PostmarkTransport - delivers through Postmark's HTTP email API.
 *
 * Mirrors the request Laravel's postmail mailer makes via Symfony's
 * PostmarkApiTransport: a single `POST https://api.postmarkapp.com/email`
 * with the server token in `X-Postmark-Server-Token`, the message mapped
 * onto Postmark's JSON fields (formatted address strings, `Headers`
 * name/value pairs, base64 `Attachments`). A non-2xx response or a
 * response carrying a non-zero `ErrorCode` becomes a transport error -
 * Postmark reports failures in the body, not only in the status.
 *
 * The HTTP boundary is injectable (MailHttpLike): MailManager hands the
 * transport the container's `http` factory (so `Http.fake()` records and
 * stubs these calls), and `config.http` covers tests directly.
 */

import type { Transport } from '@/Mail/Contracts/Transport';
import type { MailMessage } from '@/Mail/MailMessage';
import type { MailHttpLike } from '@/Mail/Transports/MailHttpClient';
import { formatAddress } from '@/Mail/MailMessage';
import { fetchMailHttp, parseJsonBody } from '@/Mail/Transports/MailHttpClient';

export interface PostmarkTransportConfig {
  /** Server API token (`key` is accepted as an alias, Laravel-style). */
  token?: string;
  key?: string;

  /** API endpoint; defaults to Postmark's outbound email route. */
  url?: string;

  /** Postmark message stream to send through. */
  messageStream?: string;

  /** HTTP client seam (defaults to the container's `http`, then fetch). */
  http?: MailHttpLike;

  [key: string]: any;
}

const DEFAULT_URL = 'https://api.postmarkapp.com/email';

export class PostmarkTransport implements Transport {
  public readonly token: string;
  public readonly url: string;

  protected http: MailHttpLike;
  protected messageStream?: string;

  constructor(
    protected config: PostmarkTransportConfig = {},
    http?: MailHttpLike
  ) {
    const token = config.token ?? config.key;

    if (!token) {
      throw new Error("The postmark mail transport requires the 'token' option (config: mail.mailers.postmark.token).");
    }

    this.token = token;
    this.url = config.url ?? DEFAULT_URL;
    this.http = http ?? config.http ?? fetchMailHttp();
    this.messageStream = config.messageStream ?? config.message_stream;
  }

  async send(message: MailMessage): Promise<void> {
    const response = await this.http
      .withHeaders({
        'Content-Type': 'application/json',
        'X-Postmark-Server-Token': this.token,
        Accept: 'application/json',
      })
      .post(this.url, this.toPayload(message));

    const body = parseJsonBody(response.body()) ?? {};

    if (!response.successful() || (body.ErrorCode !== undefined && body.ErrorCode !== 0)) {
      throw new Error(`Postmark error: ${body.Message ?? `request failed with status ${response.status()}`}`);
    }
  }

  /**
   * Map a rendered message onto Postmark's email JSON body.
   */
  toPayload(message: MailMessage): Record<string, any> {
    const join = (addresses: MailMessage['to']): string | undefined =>
      addresses.length > 0 ? addresses.map(formatAddress).join(', ') : undefined;

    const payload: Record<string, any> = {
      From: join(message.from),
      To: join(message.to),
      Subject: message.subject,
      HtmlBody: message.html,
      TextBody: message.text,
    };

    if (message.cc.length > 0) {
      payload.Cc = join(message.cc);
    }

    if (message.bcc.length > 0) {
      payload.Bcc = join(message.bcc);
    }

    if (message.replyTo.length > 0) {
      payload.ReplyTo = join(message.replyTo);
    }

    if (Object.keys(message.headers).length > 0) {
      payload.Headers = Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value }));
    }

    if (message.attachments.length > 0) {
      payload.Attachments = message.attachments.map((attachment) => ({
        Name: attachment.filename,
        Content: attachment.content.toString('base64'),
        ContentType: attachment.contentType ?? 'application/octet-stream',
        ...(attachment.inline ? { Header: `cid:${attachment.cid ?? attachment.filename}` } : {}),
      }));
    }

    if (this.messageStream) {
      payload.MessageStream = this.messageStream;
    }

    return payload;
  }
}
