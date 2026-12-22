/**
 * SesTransport - delivers through the Amazon SES JSON API.
 *
 * Mirrors Illuminate\Mail\Transport\SesTransport: every send is a
 * `SendRawEmail` request carrying the envelope sender (`Source`), the
 * recipients (`Destinations`) and the fully serialized message as
 * `RawMessage.Data` - so headers, attachments and metadata survive
 * exactly as Symfony's raw email path does in Laravel.
 *
 * Laravel injects an `Aws\Ses\SesClient`; the same seam lives here -
 * pass `client` (anything with `sendRawEmail(input)`, e.g. the AWS SDK)
 * to route through the SDK. Without one, the transport signs the JSON
 * request with Signature Version 4 (`key`/`secret`/`region`, optional
 * session `token`) and posts it to `https://email.<region>.amazonaws.com`
 * over the injectable MailHttpLike client, keeping SES a zero-dependency
 * driver (the optional-SDK alternative only loads when you hand it in).
 */

import { createHash, createHmac } from 'crypto';
import type { Transport } from '@/Mail/Contracts/Transport';
import type { MailMessage } from '@/Mail/MailMessage';
import type { MailHttpLike } from '@/Mail/Transports/MailHttpClient';
import { formatAddress } from '@/Mail/MailMessage';
import { fetchMailHttp, parseJsonBody } from '@/Mail/Transports/MailHttpClient';

/** Structural view of the AWS SDK's SES client (the optional-SDK seam). */
export interface SesClientLike {
  sendRawEmail(input: Record<string, any>): Promise<{ MessageId?: string } | any>;
}

export interface SesTransportConfig {
  /** AWS access key id / secret (required unless a client is given). */
  key?: string;
  secret?: string;

  /** AWS region; the endpoint and scope derive from it. */
  region?: string;

  /** Optional session token (temporary credentials). */
  token?: string;

  /** Override the SES endpoint entirely. */
  endpoint?: string;

  /** Extra SendRawEmail input fields (ConfigurationSetName, Tags, ...). */
  options?: Record<string, any>;

  /** Inject an SDK-shaped client instead of signing requests here. */
  client?: SesClientLike;

  /** HTTP client seam for the signing path. */
  http?: MailHttpLike;

  /** Clock seam so request dates (and signatures) are deterministic. */
  now?: () => Date;

  [key: string]: any;
}

export class SesTransport implements Transport {
  public readonly region: string;
  public readonly endpoint: string;

  protected credentials: { key: string; secret: string; token?: string } | null = null;
  protected client: SesClientLike | null = null;
  protected http: MailHttpLike;
  protected options: Record<string, any>;
  protected now: () => Date;

  constructor(
    protected config: SesTransportConfig = {},
    http?: MailHttpLike
  ) {
    this.options = { ...(config.options ?? {}) };
    this.now = config.now ?? ((): Date => new Date());

    if (config.client) {
      this.client = config.client;
      this.region = config.region ?? 'us-east-1';
      this.endpoint = config.endpoint ?? sesEndpoint(this.region);
      this.http = http ?? config.http ?? fetchMailHttp();

      return;
    }

    if (!config.key || !config.secret || !config.region) {
      throw new Error(
        'The ses mail transport requires key, secret and region (config: mail.mailers.ses.*) ' +
          'or an injected SES client.'
      );
    }

    this.credentials = { key: config.key, secret: config.secret, token: config.token };
    this.region = config.region;
    this.endpoint = config.endpoint ?? sesEndpoint(config.region);
    this.http = http ?? config.http ?? fetchMailHttp();
  }

  async send(message: MailMessage): Promise<void> {
    const input = this.toInput(message);

    if (this.client) {
      const result = await this.client.sendRawEmail(input);

      this.rememberMessageId(message, result?.MessageId);

      return;
    }

    const body = JSON.stringify(input);

    const response = await this.http
      .withHeaders(
        signSesRequest({
          endpoint: this.endpoint,
          body,
          target: 'AmazonSES.SendRawEmail',
          credentials: this.credentials as NonNullable<SesTransport['credentials']>,
          date: this.now(),
        })
      )
      .post(this.endpoint, input);

    const parsed = parseJsonBody(response.body()) ?? {};

    if (!response.successful()) {
      throw new Error(
        `AWS SES error: ${parsed.message ?? parsed.Message ?? `request failed with status ${response.status()}`}`
      );
    }

    this.rememberMessageId(message, parsed.MessageId);
  }

  /**
   * Laravel's sendRawEmail argument shape: sender, destinations and the
   * serialized message, merged with the configured extra options.
   */
  toInput(message: MailMessage): Record<string, any> {
    const input: Record<string, any> = {
      Destinations: message.recipients().map(formatAddress),
      RawMessage: { Data: Buffer.from(message.toMime(), 'utf-8').toString('base64') },
      ...this.options,
    };

    if (message.from.length > 0) {
      input.Source = formatAddress(message.from[0]);
    }

    return input;
  }

  /**
   * The SES-assigned id stays visible on the message, like Laravel's
   * X-SES-Message-ID header.
   */
  protected rememberMessageId(message: MailMessage, id: unknown): void {
    if (typeof id === 'string' && id !== '') {
      message.withHeader('X-SES-Message-ID', id);
    }
  }
}

function sesEndpoint(region: string): string {
  return `https://email.${region}.amazonaws.com`;
}

/**
 * AWS Signature Version 4 for the JSON POST the SES API expects:
 * returns the complete header set (host excluded - fetch adds it),
 * including Authorization.
 */
export function signSesRequest(params: {
  endpoint: string;
  body: string;
  target: string;
  credentials: { key: string; secret: string; token?: string };
  date: Date;
}): Record<string, string> {
  const { endpoint, body, target, credentials } = params;
  const url = new URL(endpoint);
  const host = url.host;
  const path = url.pathname === '' ? '/' : url.pathname;

  const amzDate = stamps(params.date);
  const payloadHash = sha256Hex(body);

  const headers: Record<string, string> = {
    'content-type': 'application/x-amz-json-1.1',
    'x-amz-date': amzDate,
    'x-amz-target': target,
    ...(credentials.token ? { 'x-amz-security-token': credentials.token } : {}),
  };

  const canonicalHeaders = Object.entries({ host, ...headers })
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => `${name}:${value.trim()}\n`)
    .join('');

  const signedHeaders = Object.entries({ host, ...headers })
    .map(([name]) => name)
    .sort()
    .join(';');

  const canonicalRequest = ['POST', path, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const scope = `${amzDate.slice(0, 8)}/${scopeRegion(endpoint)}/email/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const signingKey = chainSecret(credentials.secret, amzDate.slice(0, 8), scopeRegion(endpoint));
  const signature = hmac(signingKey, stringToSign).toString('hex');

  return {
    ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${credentials.key}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/**
 * Region from the endpoint: email.<region>.amazonaws.com (custom
 * endpoints fall back to us-east-1, matching how the SDK infers scope
 * from config rather than URL).
 */
function scopeRegion(endpoint: string): string {
  const match = /^https?:\/\/email\.([^.]+)\.amazonaws\.com/u.exec(endpoint);

  return match ? match[1] : 'us-east-1';
}

function stamps(date: Date): string {
  return date.toISOString().replace(/[-:]|\.\d{3}/gu, '');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf-8').digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf-8').digest();
}

function chainSecret(secret: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 'email');

  return hmac(kService, 'aws4_request');
}
