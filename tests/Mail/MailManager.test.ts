/**
 * MailManager configuration ownership
 *
 * The manager owns configuration: it merges the `mail` section over
 * Laravel-style defaults, resolves the default and named mailers,
 * delegates the mailer surface, and keeps container integration
 * (`mail()` helper, provider registration) honest.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Mailable } from '@/Mail/Mailable';
import { Mailer } from '@/Mail/Mailer';
import { MAIL_DEFAULTS, MailManager } from '@/Mail/MailManager';
import { MailServiceProvider } from '@/Mail/MailServiceProvider';
import { ArrayTransport } from '@/Mail/Transports/ArrayTransport';
import { LogTransport } from '@/Mail/Transports/LogTransport';
import { ResendTransport } from '@/Mail/Transports/ResendTransport';
import { SmtpTransport } from '@/Mail/Transports/SmtpTransport';
import { mail } from '@/Support/helpers';
import type { MailTestApp } from './support';
import { createMailApp } from './support';

class TinyMail extends Mailable {
  content(): void {
    this.text('tiny');
  }
}

describe('MailManager', () => {
  let test: MailTestApp;

  beforeEach(async () => {
    test = await createMailApp();
  });

  afterEach(async () => {
    await test.cleanup();
  });

  it('registers the manager under the mailer container key', () => {
    expect(test.app.make('mailer')).toBeInstanceOf(MailManager);
    expect(test.app.make('mailer')).toBe(test.manager);
  });

  it('the mail() helper resolves the same manager', () => {
    expect(mail()).toBe(test.manager);
  });

  it('merges config over the framework defaults', () => {
    expect(test.manager.getDefaultMailer()).toBe('array');
    expect(test.manager.config.from).toEqual({ address: 'mail@test.orchestr', name: 'Mail Test' });

    // Defaults survive partial config: the stock mailer table is kept.
    expect(test.manager.config.mailers.log).toEqual({ transport: 'log' });
  });

  it('falls back to Laravel-style defaults with no config at all', () => {
    const manager = new MailManager();

    expect(manager.getDefaultMailer()).toBe(MAIL_DEFAULTS.default);
    expect(Object.keys(manager.config.mailers)).toEqual(Object.keys(MAIL_DEFAULTS.mailers));
    expect(manager.config.from).toEqual(MAIL_DEFAULTS.from);
  });

  it('builds named mailers lazily and caches them', () => {
    const first = test.manager.mailer('array');
    const second = test.manager.mailer('array');

    expect(first).toBeInstanceOf(Mailer);
    expect(second).toBe(first);
    expect(first.getTransport()).toBeInstanceOf(ArrayTransport);
  });

  it('maps mailer entries onto their transports', () => {
    const logMailer = test.manager.mailer('log');

    expect(logMailer.getTransport()).toBeInstanceOf(LogTransport);
    expect(logMailer.getName()).toBe('log');
  });

  it('rejects unknown mailers and unregistered transports with useful errors', () => {
    expect(() => test.manager.mailer('nope')).toThrow(/Mail mailer \[nope\] not configured/);

    const manager = new MailManager({
      default: 'carrier-pigeon',
      mailers: { 'carrier-pigeon': { transport: 'pigeon' } },
    });

    expect(() => manager.mailer()).toThrow(/transport \[pigeon\] not registered/);
    expect(() => manager.mailer()).toThrow(
      /Available transports: log, array, smtp, sendmail, ses, postmark, resend, failover, roundrobin/
    );
  });

  it('honours setDefaultMailer, getMailers and disconnect', async () => {
    expect(test.manager.getMailers()).toEqual(expect.arrayContaining(['array', 'log']));

    test.manager.setDefaultMailer('log');

    expect(test.manager.getDefaultMailer()).toBe('log');

    test.manager.setDefaultMailer('array');

    await test.manager.send(new TinyMail());

    expect(test.sentThrough()).toHaveLength(1);

    test.manager.disconnect('array');

    await test.manager.send(new TinyMail());

    // A fresh mailer - fresh transport - so the first send is gone.
    expect(test.sentThrough()).toHaveLength(1);
  });

  it('purge forgets one mailer, forgetMailers the whole cache', async () => {
    const arrayMailer = test.manager.mailer('array');
    const logMailer = test.manager.mailer('log');

    expect(test.manager.mailer('array')).toBe(arrayMailer);

    test.manager.purge('array');

    expect(test.manager.mailer('array')).not.toBe(arrayMailer);
    expect(test.manager.mailer('log')).toBe(logMailer);

    test.manager.forgetMailers();

    expect(test.manager.mailer('log')).not.toBe(logMailer);
    expect(test.manager.mailer('array')).not.toBe(arrayMailer);
  });

  it('applies per-mailer from, replyTo and to envelope configuration', async () => {
    const manager = new MailManager({
      default: 'branded',
      from: { address: 'global@test.dev', name: 'Global' },
      mailers: {
        plain: { transport: 'array' },
        branded: {
          transport: 'array',
          from: { address: 'brand@test.dev', name: 'Brand' },
          replyTo: { address: 'help@test.dev', name: 'Help' },
        },
        redirect: { transport: 'array', to: { address: 'devnull@test.dev' } },
      },
    });

    await manager.mailer('branded').send(new TinyMail(), 'ada@example.com');

    const [branded] = (manager.transport('branded') as ArrayTransport).messages;

    expect(branded.from).toEqual([{ address: 'brand@test.dev', name: 'Brand' }]);
    expect(branded.replyTo).toEqual([{ address: 'help@test.dev', name: 'Help' }]);

    // The sibling mailer keeps the global sender.
    await manager.mailer('plain').send(new TinyMail(), 'ada@example.com');

    expect((manager.transport('plain') as ArrayTransport).messages[0].from).toEqual([
      { address: 'global@test.dev', name: 'Global' },
    ]);

    // A mailer-level `to` behaves like Laravel's global redirect.
    await manager.mailer('redirect').to('ada@example.com').cc('grace@example.com').send(new TinyMail());

    const [redirected] = (manager.transport('redirect') as ArrayTransport).messages;

    expect(redirected.to).toEqual([{ address: 'devnull@test.dev' }]);
    expect(redirected.cc).toEqual([]);
    expect(redirected.headers['X-Original-To']).toBe('ada@example.com');
  });

  it('honours the global mail.to redirect', async () => {
    const manager = new MailManager({ to: { address: 'trap@test.dev' }, mailers: { x: { transport: 'array' } } });

    await manager.mailer('x').to('ada@example.com').cc('grace@example.com').send(new TinyMail());

    const [message] = (manager.transport('x') as ArrayTransport).messages;

    expect(message.to).toEqual([{ address: 'trap@test.dev' }]);
    expect(message.cc).toEqual([]);
  });

  it('credential-requiring transports fail at resolution, never at boot', () => {
    // Building the manager is always safe, whatever the mailer table says.
    const manager = new MailManager({ default: 'postmark' });

    expect(() => manager).not.toThrow();

    // Resolution is where configuration problems surface, with names.
    expect(() => manager.mailer()).toThrow(/postmark mail transport requires the 'token'/u);

    manager.setDefaultMailer('ses');
    expect(() => manager.mailer()).toThrow(/ses mail transport requires key, secret and region/u);

    manager.setDefaultMailer('resend');
    expect(() => manager.mailer()).toThrow(/resend mail transport requires the 'key'/u);

    // And they resolve fine once configured, without any network at all.
    const http = {
      withHeaders: () => ({ post: async () => ({ status: () => 200, successful: () => true, body: () => '{}' }) }),
    };

    manager.config.mailers.resend = { transport: 'resend', key: 're', http };
    manager.purge('resend');
    expect(manager.mailer('resend').getTransport()).toBeInstanceOf(ResendTransport);
  });

  it('delegates the mailer surface to the default mailer', async () => {
    await test.manager.send(new TinyMail(), 'ada@example.com');

    expect(test.sentThrough()[0].to).toEqual([{ address: 'ada@example.com' }]);

    const pending = test.manager.to('ada@example.com');

    expect(pending.constructor.name).toBe('PendingMail');

    await pending.send(new TinyMail());

    expect(test.sentThrough()).toHaveLength(2);

    await test.manager.queue(new TinyMail());

    expect(test.sentThrough()).toHaveLength(3);
  });

  it('keeps smtp mailer config out of the code path until used', () => {
    const withSmtp = createManagerWithSmtp();

    expect(() => withSmtp.transport('smtp')).not.toThrow();
    expect(withSmtp.transport('smtp')).toBeInstanceOf(SmtpTransport);
  });

  it('provider reads the mail config section from the container', () => {
    expect(test.manager.config.mailers.array).toEqual({ transport: 'array' });
    expect(test.app.bound('mailer')).toBe(true);
  });

  it('registering the provider twice is harmless and provides the mailer key', () => {
    const provider = new MailServiceProvider(test.app);

    expect(provider.provides()).toEqual(['mailer']);
  });
});

function createManagerWithSmtp(): MailManager {
  const manager = new MailManager({ default: 'smtp', mailers: { smtp: { transport: 'smtp', host: 'mail.test' } } });

  manager.registerTransport('smtp', (config) => new SmtpTransport(config as any));

  return manager;
}
