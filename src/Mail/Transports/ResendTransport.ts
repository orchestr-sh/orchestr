/**
 * ResendTransport - delivers through Resend's HTTP email API.
 *
 * Mirrors Illuminate\Mail\Transport\ResendTransport: the message is
 * mapped onto Resend's JSON body (`from` a single display-formatted
 * address, `to`/`cc`/`bcc`/`reply_to` string arrays with cc/bcc removed
 * from `to`, raw `headers`, base64 `attachments` with `content_id` for
 * inline parts), and the request goes to `POST https://api.resend.com/emails`
 * with `Authorization: Bearer <key>`. Resend reports failures as
 * `{ name, message }` JSON; those become the transport error message.
 *
 * As with the other HTTP transports the client is injected (MailHttpLike)
 * so `Http.fake()` and recording stubs control the boundary.
 */

import type { Transport } from '@/Mail/Contracts/Transport';
import type { MailMessage, MailAddress } from '@/Mail/MailMessage';
import type { MailHttpLike } from '@/Mail/Transports/MailHttpClient';
import { formatAddress } from '@/Mail/MailMessage';
import { fetchMailHttp, parseJsonBody } from '@/Mail/Transports/MailHttpClient';

export interface ResendTransportConfig {
  /** Resend API key. */
  key?: string;

  /** API endpoint; defaults to Resend's emails route. */
  url?: string;

  /** HTTP client seam (defaults to the container's `http`, then fetch). */
  http?: MailHttpLike;

  [key: string]: any;
}

const DEFAULT_URL = 'https://api.resend.com/emails';

export class ResendTransport implements Transport {
  public readonly key: string;
  public readonly url: string;

  protected http: MailHttpLike;

  constructor(
    protected config: ResendTransportConfig = {},
    http?: MailHttpLike
  ) {
    if (!config.key) {
      throw new Error("The resend mail transport requires the 'key' option (config: mail.mailers.resend.key).");
    }

    this.key = config.key;
    this.url = config.url ?? DEFAULT_URL;
    this.http = http ?? config.http ?? fetchMailHttp();
  }

  async send(message: MailMessage): Promise<void> {
    const response = await this.http
      .withHeaders({
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.key}`,
      })
      .post(this.url, this.toPayload(message));

    const body = parseJsonBody(response.body()) ?? {};

    if (!response.successful()) {
      throw new Error(
        `Resend error: ${body.message ?? body.name ?? `request failed with status ${response.status()}`}`
      );
    }
  }

  /**
   * Map a rendered message onto Resend's email JSON body.
   */
  toPayload(message: MailMessage): Record<string, any> {
    const formatted = (addresses: MailAddress[]): string[] => addresses.map(formatAddress);
    const ccBcc = new Set([...message.cc, ...message.bcc].map((address) => address.address.toLowerCase()));

    const payload: Record<string, any> = {
      to: formatted(message.to.filter((address) => !ccBcc.has(address.address.toLowerCase()))),
      subject: message.subject,
    };

    if (message.from.length > 0) {
      payload.from = formatAddress(message.from[0]);
    }

    if (message.html !== undefined) {
      payload.html = message.html;
    }

    if (message.text !== undefined) {
      payload.text = message.text;
    }

    if (message.cc.length > 0) {
      payload.cc = formatted(message.cc);
    }

    if (message.bcc.length > 0) {
      payload.bcc = formatted(message.bcc);
    }

    if (message.replyTo.length > 0) {
      payload.reply_to = formatted(message.replyTo);
    }

    if (Object.keys(message.headers).length > 0) {
      payload.headers = { ...message.headers };
    }

    if (message.attachments.length > 0) {
      payload.attachments = message.attachments.map((attachment) => ({
        filename: attachment.filename,
        content: attachment.content.toString('base64'),
        content_type: attachment.contentType ?? 'application/octet-stream',
        ...(attachment.inline ? { content_id: attachment.cid ?? attachment.filename } : {}),
      }));
    }

    return payload;
  }
}
