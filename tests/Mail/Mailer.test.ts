/**
 * Mailer behaviour
 *
 * The Mailer sends; it does not describe (Mailable) and does not own
 * configuration (MailManager). These tests pin the send paths: fluent
 * `to(...).send(...)`, raw messages, recipient merging, and queueing
 * through the sync driver.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { MailMessage } from '@/Mail/MailMessage';
import { Mailable } from '@/Mail/Mailable';
import { Mailer } from '@/Mail/Mailer';
import { MessageRenderer } from '@/Mail/MessageRenderer';
import { ArrayTransport } from '@/Mail/Transports/ArrayTransport';
import type { MailTestApp } from './support';
import { createMailApp } from './support';

class WelcomeMail extends Mailable {
  constructor(public user: { email: string; name: string }) {
    super();
  }

  envelope(): void {
    this.subject('Welcome');
  }

  content(): void {
    this.html(`<p>Hello ${this.user.name}</p>`);
  }
}

class TinyMail extends Mailable {
  content(): void {
    this.text('tiny');
  }
}

describe('Mailer', () => {
  let test: MailTestApp;

  beforeEach(async () => {
    test = await createMailApp();
    test.putView('emails.welcome', '<h1>Welcome {{ user.name }}</h1>');
  });

  afterEach(async () => {
    await test.cleanup();
  });

  describe('send', () => {
    it('delivers a rendered mailable through the transport', async () => {
      await test.manager.send(new WelcomeMail({ email: 'ada@example.com', name: 'Ada' }));

      const [message] = test.sentThrough();

      expect(message.subject).toBe('Welcome');
      expect(message.html).toBe('<p>Hello Ada</p>');
      expect(message.from).toEqual([{ address: 'mail@test.orchestr', name: 'Mail Test' }]);
    });

    it('Mail.to(...).send(...) adds recipients and sends through the configured transport', async () => {
      await test.manager.to('ada@example.com').send(new WelcomeMail({ email: 'unused@example.com', name: 'Ada' }));

      const [message] = test.sentThrough();

      expect(message.to).toEqual([{ address: 'ada@example.com' }]);
    });

    it('merges send-time recipients with mailable addresses without dropping either', async () => {
      class BothMail extends Mailable {
        envelope(): void {
          this.to('built@example.com');
        }

        content(): void {
          this.text('hi');
        }
      }

      await test.manager.send(new BothMail(), ['extra@example.com']);

      const [message] = test.sentThrough();

      expect(message.to.map((address) => address.address)).toEqual(['built@example.com', 'extra@example.com']);
    });

    it('supports cc and bcc through the fluent chain', async () => {
      await test.manager
        .to('ada@example.com')
        .cc('grace@example.com')
        .bcc('secret@example.com')
        .send(new WelcomeMail({ email: 'ada@example.com', name: 'Ada' }));

      const [message] = test.sentThrough();

      expect(message.cc).toEqual([{ address: 'grace@example.com' }]);
      expect(message.bcc).toEqual([{ address: 'secret@example.com' }]);
      expect(message.recipients().map((address) => address.address)).toEqual([
        'ada@example.com',
        'grace@example.com',
        'secret@example.com',
      ]);
    });

    it('accepts an address object with a display name', async () => {
      await test.manager
        .to({ address: 'ada@example.com', name: 'Ada Lovelace' })
        .send(new WelcomeMail({ email: 'a@b.c', name: 'A' }));

      expect(test.sentThrough()[0].to).toEqual([{ address: 'ada@example.com', name: 'Ada Lovelace' }]);
    });
  });

  describe('raw messages', () => {
    it('sends subject + html without a mailable', async () => {
      await test.manager.raw('Ping', '<p>Pong</p>', (message: MailMessage) => message.addTo('ada@example.com'));

      const [message] = test.sentThrough();

      expect(message.subject).toBe('Ping');
      expect(message.html).toBe('<p>Pong</p>');
      expect(message.to).toEqual([{ address: 'ada@example.com' }]);
    });

    it('exposes html() and text() shortcuts', async () => {
      const mailer = new Mailer(new ArrayTransport(), new MessageRenderer());
      const transport = mailer.getTransport() as ArrayTransport;

      await mailer.html('<b>hi</b>', (message: MailMessage) => {
        message.subject = 'Html';
        message.addFrom('from@test.dev');
      });

      await mailer.text('plain hi', (message: MailMessage) => message.addTo('ada@example.com'));

      expect(transport.messages[0].html).toBe('<b>hi</b>');
      expect(transport.messages[0].subject).toBe('Html');
      expect(transport.messages[1].text).toBe('plain hi');
      expect(transport.messages[1].to).toEqual([{ address: 'ada@example.com' }]);
    });
  });

  describe('queued delivery', () => {
    it('queue() runs the job on the sync driver and delivers the message', async () => {
      await test.manager.queue(new WelcomeMail({ email: 'ada@example.com', name: 'Ada' }), ['ada@example.com']);

      const [message] = test.sentThrough();

      expect(message.html).toBe('<p>Hello Ada</p>');
      expect(message.to).toEqual([{ address: 'ada@example.com' }]);
    });

    it('later() also delivers through the sync driver', async () => {
      await test.manager.later(60, new WelcomeMail({ email: 'ada@example.com', name: 'Ada' }));

      expect(test.sentThrough()).toHaveLength(1);
    });

    it('explains itself when no queue subsystem is registered', async () => {
      const mailer = new Mailer(new ArrayTransport(), new MessageRenderer());

      await expect(mailer.queue(new WelcomeMail({ email: 'a@b.c', name: 'A' }))).rejects.toThrow(
        /QueueServiceProvider/
      );
    });

    it('queued sends keep the pending chain envelope choices', async () => {
      await test.manager
        .to('ada@example.com')
        .subject('Queued later')
        .from('brand@test.dev', 'Brand')
        .later(30, new WelcomeMail({ email: 'unused@example.com', name: 'Ada' }));

      const [message] = test.sentThrough();

      expect(message.subject).toBe('Queued later');
      expect(message.from).toEqual([{ address: 'brand@test.dev', name: 'Brand' }]);
    });
  });

  describe('pending mail envelope choices', () => {
    it('mailer cc()/bcc() start a chain like to() does', async () => {
      await test.manager.cc('grace@example.com').to('ada@example.com').send(new TinyMail());

      const [message] = test.sentThrough();

      expect(message.to).toEqual([{ address: 'ada@example.com' }]);
      expect(message.cc).toEqual([{ address: 'grace@example.com' }]);
    });

    it('from()/replyTo() override the mailable envelope', async () => {
      class BrandedMail extends Mailable {
        envelope(): void {
          this.subject('Hi');
        }

        content(): void {
          this.text('body');
        }
      }

      await test.manager
        .to('ada@example.com')
        .from('brand@test.dev', 'Brand')
        .replyTo('help@test.dev')
        .send(new BrandedMail());

      const [message] = test.sentThrough();

      expect(message.from).toEqual([{ address: 'brand@test.dev', name: 'Brand' }]);
      expect(message.replyTo).toEqual([{ address: 'help@test.dev' }]);
    });

    it('subject() overrides what the mailable declared', async () => {
      await test.manager
        .to('ada@example.com')
        .subject('Overridden')
        .send(new WelcomeMail({ email: 'x@y.z', name: 'A' }));

      expect(test.sentThrough()[0].subject).toBe('Overridden');
    });

    it('locale() renders through the translator in that locale, then restores it', async () => {
      const calls: Array<string | undefined> = [];
      const translator = {
        locale: 'en',
        getLocale(): string {
          return this.locale;
        },
        setLocale(locale: string): void {
          calls.push(locale);
          this.locale = locale;
        },
      };

      test.app.instance('translator', translator);

      await test.manager
        .to('ada@example.com')
        .locale('de')
        .send(new WelcomeMail({ email: 'x@y.z', name: 'A' }));

      expect(calls).toEqual(['de', 'en']);
    });

    it('a mailable declaring its own locale renders the same way', async () => {
      class LocalizedMail extends Mailable {
        constructor() {
          super();

          this.locale('fr');
        }

        content(): void {
          this.text('bonjour');
        }
      }

      const calls: Array<string | undefined> = [];
      const translator = {
        locale: 'en',
        getLocale(): string {
          return this.locale;
        },
        setLocale(locale: string): void {
          calls.push(locale);
          this.locale = locale;
        },
      };

      test.app.instance('translator', translator);

      await test.manager.send(new LocalizedMail(), 'ada@example.com');

      expect(calls).toEqual(['fr', 'en']);
    });
  });

  describe('mailer conveniences', () => {
    it('send() accepts a pre-delivery callback on the rendered message', async () => {
      await test.manager.mailer('array').send(new TinyMail(), 'ada@example.com', (message: MailMessage) => {
        message.withHeader('X-Custom', 'yes');
      });

      expect(test.sentThrough()[0].headers['X-Custom']).toBe('yes');
    });

    it('plain() sends raw text, like text()', async () => {
      const mailer = new Mailer(new ArrayTransport(), new MessageRenderer());
      const transport = mailer.getTransport() as ArrayTransport;

      await mailer.plain('plain body', (message: MailMessage) => message.addTo('ada@example.com'));

      expect(transport.messages[0].text).toBe('plain body');
      expect(transport.messages[0].to).toEqual([{ address: 'ada@example.com' }]);
    });

    it('alwaysTo redirects every send and parks the original addressing in headers', async () => {
      const mailer = new Mailer(new ArrayTransport(), new MessageRenderer());
      const transport = mailer.getTransport() as ArrayTransport;

      mailer.alwaysTo('devnull@example.com', 'Dev');

      await mailer.to('ada@example.com').cc('grace@example.com').bcc('boss@example.com').send(new TinyMail());

      const [message] = transport.messages;

      expect(message.to).toEqual([{ address: 'devnull@example.com', name: 'Dev' }]);
      expect(message.cc).toEqual([]);
      expect(message.bcc).toEqual([]);
      expect(message.headers['X-Original-To']).toBe('ada@example.com');
      expect(message.headers['X-Original-Cc']).toBe('grace@example.com');
      expect(message.headers['X-Original-Bcc']).toBe('boss@example.com');
    });

    it('alwaysFrom and alwaysReplyTo win over everything else', async () => {
      class SenderMail extends Mailable {
        envelope(): void {
          this.from('oops@test.dev').replyTo('oops-reply@test.dev');
        }

        content(): void {
          this.text('x');
        }
      }

      const mailer = new Mailer(new ArrayTransport(), new MessageRenderer());
      const transport = mailer.getTransport() as ArrayTransport;

      mailer.alwaysFrom('hello@test.dev', 'Hello');
      mailer.alwaysReplyTo('noreply@test.dev');

      await mailer.send(new SenderMail(), 'ada@example.com');

      expect(transport.messages[0].from).toEqual([{ address: 'hello@test.dev', name: 'Hello' }]);
      expect(transport.messages[0].replyTo).toEqual([{ address: 'noreply@test.dev' }]);
    });

    it('always() registers a per-mailer callback run against every message', async () => {
      const mailer = new Mailer(new ArrayTransport(), new MessageRenderer());
      const transport = mailer.getTransport() as ArrayTransport;

      const mailable = new TinyMail();
      const seen: unknown[] = [];

      mailer.always((message, source) => {
        seen.push(source);
        message.withHeader('X-Tenant', 'acme');
      });

      await mailer.send(mailable, 'ada@example.com');
      await mailer.raw('Ping', '<p>Pong</p>');

      expect(transport.messages[0].headers['X-Tenant']).toBe('acme');
      expect(transport.messages[1].headers['X-Tenant']).toBe('acme');
      expect(seen).toEqual([mailable, null]);
    });
  });
});
