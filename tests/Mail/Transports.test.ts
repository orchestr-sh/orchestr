/**
 * Transport behaviour & selection
 *
 * Everything delivery-specific sits behind the Transport contract (OCP):
 * these tests pin the array transport's recording, the log transport's
 * rendered output (injected logger + optional path file), failover
 * ordering and validation, round-robin rotation, the SMTP transport's
 * mapping against a mocked nodemailer client, the sendmail binary
 * boundary, the ses/postmark/resend HTTP boundaries, and the mailer
 * selection rules the manager applies over them all.
 */

import { readFileSync, rmSync } from 'fs';
import { describe, it, expect } from 'vitest';
import type { Handler, LogRecord } from '@/Log/Contracts/Logging';
import type { Transport } from '@/Mail/Contracts/Transport';
import type { MailHttpLike, MailHttpResponseLike } from '@/Mail/Transports/MailHttpClient';
import type { SendmailResult, SendmailRunner } from '@/Mail/Transports/SendmailTransport';
import type { SesClientLike } from '@/Mail/Transports/SesTransport';
import type { SmtpClient, SmtpMail } from '@/Mail/Transports/SmtpTransport';
import { Logger } from '@/Log/Logger';
import { MailManager } from '@/Mail/MailManager';
import { MailMessage } from '@/Mail/MailMessage';
import { ArrayTransport } from '@/Mail/Transports/ArrayTransport';
import { FailoverTransport } from '@/Mail/Transports/FailoverTransport';
import { LogTransport } from '@/Mail/Transports/LogTransport';
import { PostmarkTransport } from '@/Mail/Transports/PostmarkTransport';
import { ResendTransport } from '@/Mail/Transports/ResendTransport';
import { RoundRobinTransport } from '@/Mail/Transports/RoundRobinTransport';
import { SendmailTransport, tokenizeSendmailCommand } from '@/Mail/Transports/SendmailTransport';
import { SesTransport, signSesRequest } from '@/Mail/Transports/SesTransport';
import { SmtpTransport } from '@/Mail/Transports/SmtpTransport';

class CapturingHandler implements Handler {
  records: LogRecord[] = [];

  handle(record: LogRecord): void {
    this.records.push(record);
  }

  close(): void {}
}

class FakeSmtpClient implements SmtpClient {
  mails: SmtpMail[] = [];

  async sendMail(mail: SmtpMail): Promise<{ messageId: string }> {
    this.mails.push(mail);

    return { messageId: 'fake-1@test' };
  }
}

class ThrowingTransport implements Transport {
  public sends: MailMessage[] = [];

  public attempts: MailMessage[] = [];

  constructor(public readonly fails: boolean) {}

  async send(message: MailMessage): Promise<void> {
    this.attempts.push(message);

    if (this.fails) {
      throw new Error('transport down');
    }

    this.sends.push(message);
  }
}

/**
 * Recording stand-in for the MailHttpLike boundary the ses/postmark/
 * resend transports talk to: captures every request and replays a
 * canned response.
 */
class RecordingHttp implements MailHttpLike {
  public requests: Array<{ url: string; data: any; headers: Record<string, string> }> = [];

  constructor(public response: Partial<{ status: number; body: string }> = {}) {}

  withHeaders(headers: Record<string, string>) {
    return {
      post: async (url: string, data: any): Promise<MailHttpResponseLike> => {
        this.requests.push({ url, data, headers });

        const status = this.response.status ?? 200;
        const body = this.response.body ?? '{}';

        return {
          status: () => status,
          successful: () => status >= 200 && status < 300,
          body: () => body,
        };
      },
    };
  }
}

function sampleMessage(): MailMessage {
  const message = new MailMessage();

  message.addFrom({ address: 'shop@test.dev', name: 'Shop' });
  message.addTo('ada@example.com');
  message.addCc('grace@example.com');
  message.addBcc('boss@example.com');
  message.addReplyTo('help@test.dev');
  message.subject = 'Hello there';
  message.html = '<p>Hello ada</p>';
  message.text = 'Hello ada';
  message.withHeader('X-Campaign', 'spring');
  message.attachments.push({ filename: 'note.txt', content: Buffer.from('hi') });

  return message;
}

describe('Transports', () => {
  describe('ArrayTransport', () => {
    it('stores messages for assertions', async () => {
      const transport = new ArrayTransport();

      await transport.send(sampleMessage());

      expect(transport.messageCount()).toBe(1);
      expect(transport.messages[0].subject).toBe('Hello there');

      await transport.send(sampleMessage());

      expect(transport.messages).toHaveLength(2);
    });

    it('resets', async () => {
      const transport = new ArrayTransport();

      await transport.send(sampleMessage());
      transport.reset();

      expect(transport.messages).toEqual([]);
    });
  });

  describe('LogTransport', () => {
    it('writes the rendered message through the injected logger', async () => {
      const handler = new CapturingHandler();
      const transport = new LogTransport({ logger: new Logger(handler, { name: 'mail' }) });

      await transport.send(sampleMessage());

      expect(handler.records).toHaveLength(1);

      const { message } = handler.records[0];

      expect(message).toContain('Subject: Hello there');
      expect(message).toContain('To: ada@example.com');
      expect(message).toContain('<p>Hello ada</p>');
      expect(message).toContain('Hello ada');
      expect(message).toContain('note.txt');
      expect(handler.records[0].context).toMatchObject({
        to: ['ada@example.com', 'grace@example.com', 'boss@example.com'],
        subject: 'Hello there',
      });
    });

    it('does not interpolate curly braces from the body', async () => {
      const handler = new CapturingHandler();
      const transport = new LogTransport({ logger: new Logger(handler) });

      const message = sampleMessage();

      message.html = '<p>Hi {name}, your code is {code}</p>';

      await transport.send(message);

      expect(handler.records[0].message).toContain('Hi {name}, your code is {code}');
    });

    it('appends to a configured log path like mail.mailers.log.path', async () => {
      const path = `/tmp/orchestr-mail-log-${process.pid}-${Date.now()}.log`;
      const handler = new CapturingHandler();
      const transport = new LogTransport({ logger: new Logger(handler), path });

      try {
        await transport.send(sampleMessage());
        await transport.send(sampleMessage());

        const written = readFileSync(path, 'utf-8');

        expect(written.match(/Subject: Hello there/gu)).toHaveLength(2);
      } finally {
        rmSync(path, { force: true });
      }
    });
  });

  describe('FailoverTransport', () => {
    it('uses the first healthy transport', async () => {
      const down = new ThrowingTransport(true);
      const up = new ThrowingTransport(false);
      const failover = new FailoverTransport([down, up]);

      await failover.send(sampleMessage());

      expect(down.sends).toHaveLength(0);
      expect(up.sends).toHaveLength(1);
    });

    it('aggregates when every transport fails', async () => {
      const failover = new FailoverTransport([new ThrowingTransport(true), new ThrowingTransport(true)]);

      await expect(failover.send(sampleMessage())).rejects.toThrow(/All 2 failover mail transports failed/);
    });

    it('surfaces nothing odd for a single healthy transport', async () => {
      const up = new ThrowingTransport(false);

      await new FailoverTransport([up]).send(sampleMessage());

      expect(up.sends).toHaveLength(1);
    });
  });

  describe('SmtpTransport', () => {
    it('maps a rendered message onto nodemailer mail options', async () => {
      const client = new FakeSmtpClient();
      const transport = new SmtpTransport({ host: 'smtp.test', port: 587 }, client);

      await transport.send(sampleMessage());

      const mail = client.mails[0];

      expect(mail.from).toBe('Shop <shop@test.dev>');
      expect(mail.to).toBe('ada@example.com, grace@example.com, boss@example.com');
      expect(mail.cc).toBe('grace@example.com');
      expect(mail.bcc).toBe('boss@example.com');
      expect(mail.replyTo).toBe('help@test.dev');
      expect(mail.subject).toBe('Hello there');
      expect(mail.html).toBe('<p>Hello ada</p>');
      expect(mail.headers).toEqual({ 'X-Campaign': 'spring' });
      expect(mail.attachments).toEqual([
        { filename: 'note.txt', content: Buffer.from('hi'), contentType: undefined, cid: undefined },
      ]);
    });

    it('reuses an injected client and never imports nodemailer', async () => {
      const client = new FakeSmtpClient();
      const transport = new SmtpTransport({}, client);

      await transport.send(sampleMessage());
      await transport.send(sampleMessage());

      expect(client.mails).toHaveLength(2);
      expect(await transport.getClient()).toBe(client);
    });

    it('asks for the optional dependency when no client was provided', async () => {
      const transport = new SmtpTransport({ host: 'smtp.test' });

      // nodemailer is not installed in this repository; the lazy import
      // must surface that as an actionable error, not a module crash.
      await expect(transport.send(sampleMessage())).rejects.toThrow(/nodemailer/);
    });
  });

  describe('MailManager transport selection', () => {
    it('selects every built-in transport by mailer name', () => {
      const http = new RecordingHttp();
      const runner: SendmailRunner = async (): Promise<SendmailResult> => ({ exitCode: 0, stderr: '' });

      const manager = new MailManager({
        mailers: {
          smtp: { transport: 'smtp', client: new FakeSmtpClient() },
          sendmail: { transport: 'sendmail', runner },
          log: { transport: 'log' },
          ses: { transport: 'ses', key: 'AK', secret: 'SK', region: 'us-east-1', http },
          postmark: { transport: 'postmark', token: 'pm', http },
          resend: { transport: 'resend', key: 're', http },
          rr: { transport: 'roundrobin', mailers: ['log', 'sendmail'] },
        },
      });

      expect(manager.transport('smtp')).toBeInstanceOf(SmtpTransport);
      expect(manager.transport('sendmail')).toBeInstanceOf(SendmailTransport);
      expect(manager.transport('ses')).toBeInstanceOf(SesTransport);
      expect(manager.transport('postmark')).toBeInstanceOf(PostmarkTransport);
      expect(manager.transport('resend')).toBeInstanceOf(ResendTransport);
      expect(manager.transport('rr')).toBeInstanceOf(RoundRobinTransport);
    });

    it('builds the configured transport per mailer, mocked for smtp', async () => {
      const client = new FakeSmtpClient();

      const manager = new MailManager({
        default: 'smtp',
        mailers: {
          smtp: { transport: 'smtp', host: 'smtp.test', port: 2525, client },
          array: { transport: 'array' },
          failover: { transport: 'failover', mailers: ['array'] },
        },
      });

      manager.registerTransport('smtp', (config) => new SmtpTransport(config as any, config.client));
      manager.registerTransport('array', () => new ArrayTransport());
      manager.registerTransport(
        'failover',
        (config) => new FailoverTransport((config.mailers as string[]).map((name) => manager.transport(name)))
      );

      expect(manager.transport('smtp')).toBeInstanceOf(SmtpTransport);

      await manager.mailer('smtp').html('<p>via smtp</p>', (message: MailMessage) => message.addTo('ada@example.com'));

      expect(client.mails).toHaveLength(1);

      // Failover wraps the named siblings; the array transport receives
      // the message through it.
      await manager.mailer('failover').html('<p>via failover</p>');

      expect((manager.transport('array') as ArrayTransport).messages).toHaveLength(1);
    });

    it('fails over to the next mailer when the first transport throws', async () => {
      const up = new ThrowingTransport(false);
      const manager = new MailManager({
        mailers: {
          broken: { transport: 'custom-broken' },
          good: { transport: 'custom-good' },
          chain: { transport: 'failover', mailers: ['broken', 'good'] },
        },
      });

      manager.registerTransport('custom-broken', () => new ThrowingTransport(true));
      manager.registerTransport('custom-good', () => up);
      manager.registerTransport(
        'failover',
        (config) => new FailoverTransport((config.mailers as string[]).map((name) => manager.transport(name)))
      );

      await manager.mailer('chain').send({ subject: 'failover test', text: 'body' });

      expect(up.sends).toHaveLength(1);
    });
  });

  describe('extensibility', () => {
    it('accepts custom transports registered by name (OCP)', async () => {
      const received: MailMessage[] = [];
      const manager = new MailManager({ default: 'memory', mailers: { memory: { transport: 'memory' } } });

      manager.registerTransport('memory', () => ({
        send: async (message: MailMessage) => {
          received.push(message);
        },
      }));

      await manager.send({ subject: 'custom', text: 'body' });

      expect(received).toHaveLength(1);
    });
  });

  describe('MIME serialization', () => {
    it('writes headers, an alternative multipart body and encoded parts', () => {
      const mime = sampleMessage().toMime(new Date(Date.UTC(2026, 11, 22, 10, 30, 0)));

      expect(mime).toContain('Date: Tue, 22 Dec 2026 10:30:00 GMT');
      expect(mime).toContain('From: Shop <shop@test.dev>');
      expect(mime).toContain('To: ada@example.com');
      expect(mime).toContain('Cc: grace@example.com');
      expect(mime).toContain('Bcc: boss@example.com');
      expect(mime).toContain('Reply-To: help@test.dev');
      expect(mime).toContain('Subject: Hello there');
      expect(mime).toContain('X-Campaign: spring');
      expect(mime).toContain('Message-ID: <');
      expect(mime).toContain('MIME-Version: 1.0');

      expect(mime).toMatch(/Content-Type: multipart\/alternative; boundary="/u);

      const text = decodeMimePart(mime, 'text/plain');
      const html = decodeMimePart(mime, 'text/html');

      expect(text).toBe('Hello ada');
      expect(html).toBe('<p>Hello ada</p>');
    });

    it('emits mixed parts for attachments with cids for inline files', () => {
      const message = sampleMessage();

      message.attachments.push({
        filename: 'logo.png',
        content: Buffer.from('png'),
        contentType: 'image/png',
        inline: true,
        cid: 'logo',
      });

      const mime = message.toMime();

      expect(mime).toMatch(/Content-Type: multipart\/mixed; boundary="/u);
      expect(mime).toContain('Content-Disposition: attachment; filename="note.txt"');
      expect(mime).toContain('Content-Type: image/png; name="logo.png"');
      expect(mime).toContain('Content-ID: <logo>');
      expect(decodeMimePart(mime, 'image/png')).toBe('png');
    });

    it('folds non-ASCII subjects into encoded words', () => {
      const message = sampleMessage();

      message.subject = 'Grüß Gott';

      const encoded = Buffer.from('Grüß Gott', 'utf-8').toString('base64');

      expect(message.toMime()).toContain(`Subject: =?UTF-8?B?${encoded}?=`);
    });
  });

  describe('SendmailTransport', () => {
    it('tokenizes the configured command, quoting and all', () => {
      expect(tokenizeSendmailCommand('/usr/sbin/sendmail -bs')).toEqual(['/usr/sbin/sendmail', '-bs']);
      expect(tokenizeSendmailCommand('"/usr/lib/my sendmail" -t')).toEqual(['/usr/lib/my sendmail', '-t']);
      expect(() => tokenizeSendmailCommand('sendmail "unbalanced')).toThrow(/Unbalanced quote/);
      expect(() => tokenizeSendmailCommand('sendmail -X$(nope)\nMAIL')).toThrow(/newlines or NUL/u);
      expect(() => tokenizeSendmailCommand('sendmail \u0001x')).toThrow(/control characters/u);
    });

    it('spawns the binary with argv and pipes the serialized message to stdin', async () => {
      const calls: Array<{ command: string; args: string[]; input: string }> = [];
      const runner: SendmailRunner = async (command, args, input): Promise<SendmailResult> => {
        calls.push({ command, args, input });

        return { exitCode: 0, stderr: '' };
      };

      const transport = new SendmailTransport({ path: '/usr/sbin/sendmail -t', runner });

      await transport.send(sampleMessage());

      expect(calls[0].command).toBe('/usr/sbin/sendmail');
      expect(calls[0].args).toEqual(['-t']);
      expect(calls[0].input).toContain('Subject: Hello there');
      expect(calls[0].input).toContain('To: ada@example.com');
      expect(decodeMimePart(calls[0].input, 'text/html')).toBe('<p>Hello ada</p>');
    });

    it('reports non-zero exits with the binary output', async () => {
      const runner: SendmailRunner = async (): Promise<SendmailResult> => ({ exitCode: 71, stderr: 'quota full' });

      const transport = new SendmailTransport({ path: '/usr/sbin/sendmail', runner });

      await expect(transport.send(sampleMessage())).rejects.toThrow(/exited with code 71[\s\S]*quota full/u);
    });

    it('names the binary when the spawn boundary itself fails', async () => {
      const transport = new SendmailTransport({ path: '/no/such/sendmail' });

      // The real spawn boundary: a missing binary must surface as an
      // actionable transport error, not an unhandled stream failure.
      await expect(transport.send(sampleMessage())).rejects.toThrow(/could not run \[\/no\/such\/sendmail\]/u);
    });
  });

  describe('PostmarkTransport', () => {
    it('requires its server token at resolution', () => {
      expect(() => new PostmarkTransport({})).toThrow(/postmark mail transport requires the 'token'/u);

      const manager = new MailManager({ default: 'postmark' });

      expect(() => manager.mailer()).toThrow(/postmark mail transport requires/u);
    });

    it('posts the message to the email endpoint with token and payload', async () => {
      const http = new RecordingHttp({ body: JSON.stringify({ MessageId: 'pm-1', Status: 'Ok' }) });
      const transport = new PostmarkTransport({ key: 'server-token', messageStream: 'broadcast' }, http);

      await transport.send(sampleMessage());

      const request = http.requests[0];

      expect(request.url).toBe('https://api.postmarkapp.com/email');
      expect(request.headers['X-Postmark-Server-Token']).toBe('server-token');

      const payload = request.data;

      expect(payload).toMatchObject({
        From: 'Shop <shop@test.dev>',
        To: 'ada@example.com',
        Cc: 'grace@example.com',
        Bcc: 'boss@example.com',
        ReplyTo: 'help@test.dev',
        Subject: 'Hello there',
        HtmlBody: '<p>Hello ada</p>',
        TextBody: 'Hello ada',
        MessageStream: 'broadcast',
      });
      expect(payload.Headers).toEqual([{ Name: 'X-Campaign', Value: 'spring' }]);
      expect(payload.Attachments).toEqual([
        { Name: 'note.txt', Content: Buffer.from('hi').toString('base64'), ContentType: 'application/octet-stream' },
      ]);
    });

    it('surfaces Postmark error bodies', async () => {
      const http = new RecordingHttp({ status: 400, body: JSON.stringify({ ErrorCode: 400, Message: 'Unverified' }) });
      const transport = new PostmarkTransport({ token: 't' }, http);

      await expect(transport.send(sampleMessage())).rejects.toThrow(/Postmark error: Unverified/u);
    });
  });

  describe('ResendTransport', () => {
    it('requires its api key at resolution', () => {
      expect(() => new ResendTransport({})).toThrow(/resend mail transport requires the 'key'/u);
    });

    it('posts the email JSON with bearer auth and split addressing', async () => {
      const http = new RecordingHttp({ body: JSON.stringify({ id: 'resend-1' }) });
      const transport = new ResendTransport({ key: 're-key' }, http);

      await transport.send(sampleMessage());

      const request = http.requests[0];

      expect(request.headers['Authorization']).toBe('Bearer re-key');
      expect(request.data).toMatchObject({
        from: 'Shop <shop@test.dev>',
        to: ['ada@example.com'],
        cc: ['grace@example.com'],
        bcc: ['boss@example.com'],
        reply_to: ['help@test.dev'],
        subject: 'Hello there',
        html: '<p>Hello ada</p>',
        text: 'Hello ada',
        headers: { 'X-Campaign': 'spring' },
      });
      expect(request.data.attachments).toEqual([
        {
          filename: 'note.txt',
          content: Buffer.from('hi').toString('base64'),
          content_type: 'application/octet-stream',
        },
      ]);
    });

    it('reports Resend API errors', async () => {
      const http = new RecordingHttp({
        status: 422,
        body: JSON.stringify({ name: 'validation_error', message: 'bad from' }),
      });
      const transport = new ResendTransport({ key: 'k' }, http);

      await expect(transport.send(sampleMessage())).rejects.toThrow(/Resend error: bad from/u);
    });
  });

  describe('SesTransport', () => {
    it('requires credentials or a client at resolution', () => {
      expect(() => new SesTransport({ region: 'us-west-2' })).toThrow(
        /ses mail transport requires key, secret and region/u
      );
    });

    it('routes through an injected SDK-shaped client (optional-SDK seam)', async () => {
      const inputs: Array<Record<string, any>> = [];
      const client: SesClientLike = {
        sendRawEmail: async (input) => {
          inputs.push(input);

          return { MessageId: 'ses-1' };
        },
      };

      const transport = new SesTransport({ client, options: { ConfigurationSetName: 'transactional' } });

      const message = sampleMessage();

      await transport.send(message);

      expect(inputs[0]).toMatchObject({ Source: 'Shop <shop@test.dev>', ConfigurationSetName: 'transactional' });
      expect(inputs[0].Destinations).toEqual(['ada@example.com', 'grace@example.com', 'boss@example.com']);
      expect(Buffer.from(inputs[0].RawMessage.Data, 'base64').toString()).toContain('Subject: Hello there');
      expect(inputs.length).toBe(1);
      expect(message.headers['X-SES-Message-ID']).toBe('ses-1');
    });

    it('signs and posts SendRawEmail against the SES JSON API', async () => {
      const http = new RecordingHttp({ body: JSON.stringify({ MessageId: 'ses-2' }) });
      const transport = new SesTransport(
        {
          key: 'AKIDEXAMPLE',
          secret: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
          region: 'us-east-1',
          token: 'SESSION',
          now: () => new Date(Date.UTC(2026, 11, 22, 10, 30, 0)),
        },
        http
      );

      const message = sampleMessage();

      await transport.send(message);

      const request = http.requests[0];

      expect(request.url).toBe('https://email.us-east-1.amazonaws.com');
      expect(request.headers['x-amz-target']).toBe('AmazonSES.SendRawEmail');
      expect(request.headers['x-amz-date']).toBe('20261222T103000Z');
      expect(request.headers['x-amz-security-token']).toBe('SESSION');
      expect(request.data.Destinations).toContain('ada@example.com');
      expect(Buffer.from(request.data.RawMessage.Data, 'base64').toString()).toContain('To: ada@example.com');

      const authorization = request.headers['Authorization'];

      expect(authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261222\/us-east-1\/email\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/u
      );

      // The message keeps the SES id like Laravel's header does.
      expect(message.headers['X-SES-Message-ID']).toBe('ses-2');
    });

    it('signs deterministically for identical input and reacts to credentials', async () => {
      const date = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
      const http = new RecordingHttp();
      const transport = new SesTransport({ key: 'AK', secret: 'SK', region: 'eu-west-1', now: () => date }, http);

      await transport.send(sampleMessage());

      const request = http.requests[0];

      // The transport's header is exactly what signing the same request
      // through the exported signer produces.
      const expected = signSesRequest({
        endpoint: transport.endpoint,
        body: JSON.stringify(request.data),
        target: 'AmazonSES.SendRawEmail',
        credentials: { key: 'AK', secret: 'SK' },
        date,
      });

      expect(request.headers['Authorization']).toBe(expected['Authorization']);
      expect(request.headers['x-amz-date']).toBe(expected['x-amz-date']);

      const other = new RecordingHttp();

      await new SesTransport({ key: 'AK', secret: 'OTHER', region: 'eu-west-1', now: () => date }, other).send(
        sampleMessage()
      );

      expect(other.requests[0].headers['Authorization']).not.toBe(request.headers['Authorization']);
    });
  });

  describe('RoundRobinTransport', () => {
    it('requires at least one mailer', () => {
      expect(() => new RoundRobinTransport([])).toThrow(/roundrobin mail transport requires at least one mailer/u);
    });

    it('rotates deterministically, one step per message', async () => {
      const first = new ThrowingTransport(false);
      const second = new ThrowingTransport(false);
      const roundrobin = new RoundRobinTransport([first, second]);

      for (let i = 0; i < 3; i++) {
        await roundrobin.send(sampleMessage());
      }

      expect(first.sends).toHaveLength(2);
      expect(second.sends).toHaveLength(1);
    });

    it('advances past a failing transport within the same send', async () => {
      const down = new ThrowingTransport(true);
      const up = new ThrowingTransport(false);
      const roundrobin = new RoundRobinTransport([down, up]);

      await roundrobin.send(sampleMessage());

      expect(down.attempts).toHaveLength(1);
      expect(up.sends).toHaveLength(1);

      // Rotation counts every attempt: the next message starts one step
      // further along the list.
      await roundrobin.send(sampleMessage());

      expect(up.sends).toHaveLength(2);
      expect(down.attempts).toHaveLength(2);
    });

    it('aggregates when every transport fails', async () => {
      const roundrobin = new RoundRobinTransport([new ThrowingTransport(true), new ThrowingTransport(true)]);

      await expect(roundrobin.send(sampleMessage())).rejects.toThrow(/All 2 round-robin mail transports failed/u);
    });
  });

  describe('MailManager failover/roundrobin configuration', () => {
    it('rejects empty or malformed mailer lists at resolution', () => {
      const manager = new MailManager({
        mailers: {
          array: { transport: 'array' },
          'fo-missing': { transport: 'failover' },
          'fo-empty': { transport: 'failover', mailers: [] },
          'rr-empty': { transport: 'roundrobin', mailers: [] },
          'rr-unknown': { transport: 'roundrobin', mailers: ['ghost'] },
        },
      });

      expect(() => manager.mailer('fo-missing')).toThrow(/failover mail transport requires a mailers array/u);
      expect(() => manager.mailer('fo-empty')).toThrow(/failover mail transport requires at least one mailer/u);
      expect(() => manager.mailer('rr-empty')).toThrow(/roundrobin mail transport requires at least one mailer/u);
      expect(() => manager.mailer('rr-unknown')).toThrow(/Mail mailer \[ghost\] not configured/u);
    });

    it('rotates across named mailers', async () => {
      const manager = new MailManager({
        default: 'roundrobin',
        mailers: {
          a: { transport: 'array' },
          b: { transport: 'array' },
          roundrobin: { transport: 'roundrobin', mailers: ['a', 'b'] },
        },
      });

      await manager.send({ subject: 'one', text: 'x' });
      await manager.send({ subject: 'two', text: 'x' });
      await manager.send({ subject: 'three', text: 'x' });

      expect((manager.transport('a') as ArrayTransport).messages.map((message) => message.subject)).toEqual([
        'one',
        'three',
      ]);
      expect((manager.transport('b') as ArrayTransport).messages.map((message) => message.subject)).toEqual(['two']);
    });
  });
});

/**
 * Extract a base64-encoded part of a serialized MIME document by its
 * declared Content-Type, newlines folded back out.
 */
function decodeMimePart(mime: string, contentType: string): string {
  const pattern = new RegExp(
    `Content-Type: ${contentType}[^\\r\\n]*(?:\\r\\n[^\\r\\n]+)*\\r\\n\\r\\n([\\s\\S]*?)(?=\\r\\n--|\\r\\n$|$)`,
    'u'
  );
  const match = pattern.exec(mime);

  if (!match) {
    throw new Error(`No [${contentType}] part found in:\n${mime}`);
  }

  return Buffer.from(match[1].replace(/\r?\n/gu, ''), 'base64').toString('utf-8');
}
