/**
 * Mail.fake() and the Mail facade
 *
 * The facade is a container proxy over the `mailer` binding, and fake()
 * swaps that binding for the MailFake recorder (bound through the shared
 * Testing installer so facade and TestCase entry points agree). These
 * tests pin the send paths the facade exposes and the assertion surface
 * the ticket promises: fake / assertSent / assertSentTo / assertNotSent.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Mail } from '@/Facades/Mail';
import { Mailable } from '@/Mail/Mailable';
import { Facade } from '@/Support/Facade';
import { Mail as TestingMail } from '@/Testing/Fakes';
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

class FarewellMail extends Mailable {
  content(): void {
    this.text('Goodbye');
  }
}

describe('Mail fake', () => {
  let test: MailTestApp;

  beforeEach(async () => {
    test = await createMailApp();
  });

  afterEach(async () => {
    TestingMail.stop();
    await test.cleanup();
  });

  it('Mail.fake() rebinds the mailer key and returns the recorder', () => {
    const fake = Mail.fake();

    expect(test.app.make('mailer')).toBe(fake);
    expect(Facade.getFacadeApplication().make('mailer')).toBe(fake);
  });

  it('records sends instead of delivering them', async () => {
    const fake = Mail.fake();

    await Mail.to('ada@example.com').send(new WelcomeMail({ email: 'ada@example.com', name: 'Ada' }));

    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].recipients).toEqual(['ada@example.com']);

    // The real transport saw nothing.
    expect(test.sentThrough()).toHaveLength(0);
  });

  it('assertSent accepts a class, a callback, or both', async () => {
    const fake = Mail.fake();

    await Mail.to('ada@example.com').send(new WelcomeMail({ email: 'a@b.c', name: 'Ada' }));
    await Mail.send(new FarewellMail(), ['grace@example.com']);

    fake.assertSent(WelcomeMail);
    fake.assertSent(FarewellMail, (mailable) => mailable instanceof FarewellMail);
    Mail.assertSent((mailable: unknown) => mailable instanceof WelcomeMail);
  });

  it('assertSentTo matches recipients, including cc chains', async () => {
    const fake = Mail.fake();

    await Mail.to('ada@example.com')
      .cc('grace@example.com')
      .send(new WelcomeMail({ email: 'a@b.c', name: 'A' }));

    fake.assertSentTo('ada@example.com');
    fake.assertSentTo('grace@example.com');
    fake.assertSentTo('ada@example.com', WelcomeMail);
    Mail.assertSentTo('grace@example.com', WelcomeMail);
  });

  it('assertNotSent / assertNotSentTo / assertNothingSent', async () => {
    const fake = Mail.fake();

    fake.assertNothingSent();
    fake.assertNotSent(WelcomeMail);
    fake.assertNotSentTo('ada@example.com');

    await Mail.to('ada@example.com').send(new WelcomeMail({ email: 'a@b.c', name: 'A' }));

    fake.assertNotSent(FarewellMail);
    fake.assertNotSentTo('grace@example.com');

    expect(() => fake.assertNothingSent()).toThrow(/Expected no mail to be sent/);
    expect(() => fake.assertNotSent(WelcomeMail)).toThrow(/unexpectedly sent/);
    expect(() => fake.assertSentTo('nobody@example.com')).toThrow(/No mail was sent to \[nobody@example.com\]/);
    expect(() => fake.assertSentTo('ada@example.com', FarewellMail)).toThrow(/No mail \[FarewellMail\] was sent/);
  });

  it('records queue() and later() as queued messages', async () => {
    const fake = Mail.fake();

    await Mail.queue(new WelcomeMail({ email: 'a@b.c', name: 'A' }), ['ada@example.com']);
    await Mail.later(60, new FarewellMail(), ['grace@example.com']);

    fake.assertQueued(WelcomeMail);
    fake.assertQueued(FarewellMail);
    fake.assertNothingSent();

    expect(fake.queued.map((record) => record.recipients)).toEqual([['ada@example.com'], ['grace@example.com']]);
  });

  it('supports queueing through the fluent chain and raw messages', async () => {
    const fake = Mail.fake();

    await Mail.to('ada@example.com').queue(new WelcomeMail({ email: 'a@b.c', name: 'A' }));

    fake.assertQueued(WelcomeMail);
    fake.assertNotSentTo('nobody@example.com');

    await Mail.raw('Ping', '<p>Pong</p>', (message) => message.addTo('ops@app.test'));

    fake.assertSent((mailable: any) => mailable.subject === 'Ping');
    fake.assertSentTo('ops@app.test');
  });

  it('shares the active fake with the Testing installer', async () => {
    const fake = Mail.fake();

    expect(TestingMail.instance()).toBe(fake);

    await Mail.send(new FarewellMail(), ['ada@example.com']);

    TestingMail.assertSent(FarewellMail);
    expect(() => TestingMail.assertNotSent(FarewellMail)).toThrow(/unexpectedly sent/);
  });

  it('assertSentTimes counts occurrences', async () => {
    const fake = Mail.fake();

    await Mail.send(new FarewellMail());
    await Mail.send(new FarewellMail());

    fake.assertSentTimes(FarewellMail, 2);

    expect(() => fake.assertSentTimes(FarewellMail, 3)).toThrow(/to be sent 3 time\(s\), but it was sent 2/);
  });

  it('records mailer selection and asserts through it', async () => {
    const fake = Mail.fake();

    await Mail.mailer('ses')
      .to('ada@example.com')
      .send(new WelcomeMail({ email: 'a@b.c', name: 'A' }));
    await Mail.mailer('postmark').queue(new FarewellMail(), ['grace@example.com']);

    fake.assertSentThrough('ses', WelcomeMail);
    fake.assertQueuedThrough('postmark', FarewellMail);
    fake.assertNotSentThrough('postmark');
    fake.assertNotQueuedThrough('ses');
    expect(fake.getMailersUsed()).toEqual(['ses', 'postmark']);

    expect(() => fake.assertSentThrough('resend')).toThrow(/No mail.*was sent/u);
    expect(() => fake.assertNotSentThrough('ses')).toThrow(/unexpectedly sent through \[ses\]/u);
  });

  it('splits to/cc/bcc for recipient assertions', async () => {
    const fake = Mail.fake();

    await Mail.to('ada@example.com').cc('grace@example.com').bcc('boss@example.com').send(new FarewellMail());

    const [record] = fake.sent;

    expect(record.to).toEqual(['ada@example.com']);
    expect(record.cc).toEqual(['grace@example.com']);
    expect(record.bcc).toEqual(['boss@example.com']);
    expect(record.recipients).toEqual(['ada@example.com', 'grace@example.com', 'boss@example.com']);

    fake.assertSentTo('grace@example.com');
    fake.assertSentToCc('grace@example.com');
    fake.assertSentToBcc('boss@example.com');
    fake.assertNotSentToCc('boss@example.com');
    fake.assertNotSentToBcc('grace@example.com');

    expect(() => fake.assertSentToCc('nobody@example.com')).toThrow(/No mail was cc'd to \[nobody@example.com\]/u);
    expect(() => fake.assertNotSentToCc('grace@example.com')).toThrow(/unexpectedly cc'd/u);
  });

  it('records raw, html, plain and text sends with their messages', async () => {
    const fake = Mail.fake();

    await Mail.raw('Ping', '<p>Pong</p>', (message) => message.addTo('ops@app.test'));
    await Mail.html('<b>body</b>', (message) => {
      message.addCc('grace@app.test');
      message.subject = 'Html one';
    });
    await Mail.plain('plain text', (message) => message.addTo('ada@app.test'));

    fake.assertSent((mailable: any) => mailable.subject === 'Ping');
    fake.assertSentTo('ops@app.test');
    fake.assertSentToCc('grace@app.test');
    fake.assertSentTo('ada@app.test');

    expect(fake.sent[1].subject).toBe('Html one');
    expect(fake.sent[2].mailable.text).toBe('plain text');
    expect(fake.sent.map((record) => record.message?.text ?? record.message?.html)).toEqual([
      '<p>Pong</p>',
      '<b>body</b>',
      'plain text',
    ]);
  });

  it('records the later() delay and pending-chain envelope choices', async () => {
    const fake = Mail.fake();

    await Mail.to('ada@example.com').subject('Delayed').from('brand@test.dev').later(60, new FarewellMail());

    expect(fake.queued).toHaveLength(1);
    expect(fake.queued[0].delay).toBe(60);
    expect(fake.queued[0].subject).toBe('Delayed');
    expect(fake.queued[0].from).toBe('brand@test.dev');

    fake.assertQueued(FarewellMail, (mailable, recipients) => recipients.includes('ada@example.com'));
  });

  it('fake() never touches transports: an unresolvable default mailer stays unbothered', async () => {
    // A default mailer that cannot resolve at all: fake() swaps the
    // binding without building mailers or transports, so sending records.
    test.manager.setDefaultMailer('carrier-pigeon');
    expect(() => test.manager.mailer()).toThrow(/not configured/u);

    const fake = Mail.fake();

    await Mail.to('ada@example.com').send(new FarewellMail());

    fake.assertSent(FarewellMail);

    // No mailer was ever built behind the fake: the cache stays empty.
    expect((test.manager as unknown as { mailers: Map<string, unknown> }).mailers.size).toBe(0);
  });
});
