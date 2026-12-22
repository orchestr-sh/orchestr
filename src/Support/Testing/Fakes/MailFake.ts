/**
 * MailFake
 *
 * Test double for the mailer: records every message the application sends
 * (or queues) instead of delivering it, and offers Laravel-style
 * assertions. Bound under the `mailer` container key - the Mail facade's
 * fake() swaps the MailManager out wholesale for this recorder, so no
 * mailer is built and no transport is ever touched while faking.
 *
 * Mirrors Illuminate\Support\Testing\Fakes\MailerFake, extended to keep
 * the parts assertions actually reach for: split to/cc/bcc lists, the
 * raw MailMessage behind html/raw/plain sends, the delay of later() and
 * the mailer name a send went through.
 *
 * @example
 * ```typescript
 * const mail = new MailFake();
 *
 * await mail.to('ada@example.com').send(new WelcomeEmail(user));
 *
 * mail.assertSent(WelcomeEmail, (mailable) => mailable.subject === 'Welcome');
 * mail.assertNotSent(new PasswordReset());
 * ```
 */

import type { RecipientBag } from '@/Mail/Mailer';
import type { AddressLike } from '@/Mail/MailMessage';
import { MailMessage, normalizeAddress, normalizeAddresses } from '@/Mail/MailMessage';

/**
 * A message matched by name, class, instance or predicate
 */
export type MailableMatcher = string | object | ((message: any) => boolean);

/**
 * One recorded send
 */
export interface SentMail {
  /** The mailable (or message payload) that was sent */
  mailable: any;

  /** Recipients the mail was addressed to (to + cc + bcc, in order) */
  recipients: string[];

  /** Primary recipients, when the send carried addressing */
  to?: string[];

  /** CC recipients, when the send carried addressing */
  cc?: string[];

  /** BCC recipients, when the send carried addressing */
  bcc?: string[];

  /** Sender override on the send, when one was given */
  from?: string;

  /** Subject the send carried, when it was recorded up front */
  subject?: string;

  /** Mailer name the message went through, when one was selected */
  mailer?: string;

  /** Delay passed to later(), when the send was queued with one */
  delay?: number | Date;

  /**
   * The underlying MailMessage for raw/html/plain sends (those have no
   * mailable of their own - the message is the payload).
   */
  message?: MailMessage;
}

/**
 * The fluent chain MailFake::to() hands back - shaped after
 * PendingMail: addressing plus the send-time envelope choices, and
 * send/queue/later.
 */
export interface PendingFakeMail {
  to(...recipients: AddressLike[]): PendingFakeMail;
  cc(...recipients: AddressLike[]): PendingFakeMail;
  bcc(...recipients: AddressLike[]): PendingFakeMail;
  from(address: AddressLike, name?: string): PendingFakeMail;
  replyTo(address: AddressLike, name?: string): PendingFakeMail;
  subject(subject: string): PendingFakeMail;
  locale(locale: string): PendingFakeMail;
  send(mailable: any): Promise<void>;
  queue(mailable: any): Promise<void>;
  later(delay: number | Date, mailable: any): Promise<void>;
}

export class MailFake {
  /**
   * Every message sent through this fake, in order
   */
  public readonly sent: SentMail[] = [];

  /**
   * Every message queued through this fake, in order
   */
  public readonly queued: SentMail[] = [];

  /**
   * Names passed to mailer(), in selection order - the fake records
   * which mailer code asked for, so assertions can distinguish them.
   */
  public readonly mailersUsed: string[] = [];

  /**
   * The mailer name the next send is attributed to
   */
  protected activeMailer?: string;

  /**
   * Address the next send to these recipients
   * Laravel: Mail::to()
   */
  to(...recipients: Array<AddressLike | AddressLike[]>): PendingFakeMail {
    const bag: RecipientBag = { to: recipients.flat() };

    return this.pending(bag);
  }

  /**
   * Start a chain with CC recipients collected first.
   * Laravel: Mail::cc()
   */
  cc(...recipients: Array<AddressLike | AddressLike[]>): PendingFakeMail {
    const bag: RecipientBag = { cc: recipients.flat() };

    return this.pending(bag);
  }

  /**
   * Start a chain with BCC recipients collected first.
   * Laravel: Mail::bcc()
   */
  bcc(...recipients: Array<AddressLike | AddressLike[]>): PendingFakeMail {
    const bag: RecipientBag = { bcc: recipients.flat() };

    return this.pending(bag);
  }

  /**
   * Record a raw message like Mailer::raw(); the recorded "mailable" is
   * a `{ subject, html, message }` stand-in so assertions still have
   * something matching to read, and the MailMessage rides along for
   * recipient/body inspection.
   * Laravel: Mail::raw()
   */
  async raw(
    subject: string,
    html?: string | ((message: MailMessage) => any),
    callback?: (message: MailMessage) => any
  ): Promise<void> {
    const message = new MailMessage();

    message.subject = subject;

    if (typeof html === 'function') {
      await html(message);
    } else if (html !== undefined) {
      message.html = html;
    }

    if (callback) {
      await callback(message);
    }

    this.record(this.sent, {
      mailable: { subject: message.subject, html: message.html, message },
      subject: message.subject,
      message,
      ...this.addressingOf(message),
    });
  }

  /**
   * Record raw HTML like Mailer::html().
   * Laravel: Mail::html()
   */
  async html(html: string, callback?: (message: MailMessage) => any): Promise<void> {
    await this.raw('', html, callback);
  }

  /**
   * Record raw text like Mailer::text().
   * Laravel: Mail::text()
   */
  async text(text: string, callback?: (message: MailMessage) => any): Promise<void> {
    const message = new MailMessage();

    message.text = text;

    if (callback) {
      await callback(message);
    }

    this.record(this.sent, {
      mailable: { text, message },
      message,
      ...this.addressingOf(message),
    });
  }

  /**
   * Alias of text(), like Mailer::plain().
   * Laravel: Mail::plain()
   */
  async plain(text: string, callback?: (message: MailMessage) => any): Promise<void> {
    await this.text(text, callback);
  }

  /**
   * Always resolve to the fake itself, mirroring
   * MailManager::mailer() so code paths that name a mailer still record
   * against this fake - and recording the name for assertSentThrough.
   * Laravel: Mail::mailer()
   */
  mailer(name?: string): this {
    if (name !== undefined) {
      this.mailersUsed.push(name);
      this.activeMailer = name;
    }

    return this;
  }

  /**
   * Send a mailable to the given recipients
   * Laravel: Mail::send($mailable) / Mail::to(...)->send(...)
   */
  async send(mailable: any, recipients: AddressLike | AddressLike[] = []): Promise<void> {
    this.record(this.sent, { mailable, ...this.addressingOfInput(recipients) });
  }

  /**
   * Queue a mailable; the fake records it without dispatching a job
   * Laravel: Mail::queue()
   */
  async queue(mailable: any, recipients: AddressLike | AddressLike[] = []): Promise<void> {
    this.record(this.queued, { mailable, ...this.addressingOfInput(recipients) });
  }

  /**
   * Alias of queue(), like Mail::later() - the delay is recorded.
   * Laravel: Mail::later()
   */
  async later(delay: number | Date, mailable: any, recipients: AddressLike | AddressLike[] = []): Promise<void> {
    this.record(this.queued, { delay, mailable, ...this.addressingOfInput(recipients) });
  }

  // ==================== Assertions ====================

  /**
   * Assert a matching mailable was sent
   * Laravel: Mail::assertSent()
   */
  assertSent(matcher: MailableMatcher, callback?: (mailable: any, recipients: string[]) => boolean): void {
    this.assertMatching(this.sent, matcher, callback, 'sent');
  }

  /**
   * Assert no matching mailable was sent
   * Laravel: Mail::assertNotSent()
   */
  assertNotSent(matcher: MailableMatcher, callback?: (mailable: any, recipients: string[]) => boolean): void {
    this.assertNotMatching(this.sent, matcher, callback, 'sent');
  }

  /**
   * Assert a matching mailable was queued
   * Laravel: Mail::assertQueued()
   */
  assertQueued(matcher: MailableMatcher, callback?: (mailable: any, recipients: string[]) => boolean): void {
    this.assertMatching(this.queued, matcher, callback, 'queued');
  }

  /**
   * Assert no matching mailable was queued
   * Laravel: Mail::assertNotQueued()
   */
  assertNotQueued(matcher: MailableMatcher, callback?: (mailable: any, recipients: string[]) => boolean): void {
    this.assertNotMatching(this.queued, matcher, callback, 'queued');
  }

  /**
   * Assert a message was sent to the given recipient (optionally of a
   * matching mailable). Recipients cover to, cc and bcc alike.
   * Laravel: Mail::assertSentTo()
   */
  assertSentTo(recipient: AddressLike, matcher?: MailableMatcher, callback?: (mailable: any) => boolean): void {
    this.assertIn(this.matchRecipient(this.sent, recipient), recipient, matcher, callback, 'sent');
  }

  /**
   * Assert no matching message went to the given recipient.
   * Laravel: Mail::assertNotSentTo()
   */
  assertNotSentTo(recipient: AddressLike, matcher?: MailableMatcher, callback?: (mailable: any) => boolean): void {
    const matching = this.matchRecipient(this.sent, recipient);

    if (matcher === undefined) {
      if (matching.length > 0) {
        throw new Error(
          `Mail was unexpectedly sent to [${normalizeAddress(recipient).address}]: ` +
            `${matching.map((record) => describe(record.mailable)).join(', ')}.`
        );
      }

      return;
    }

    this.assertNotMatching(matching, matcher, callback, 'sent');
  }

  /**
   * Assert a message went to the recipient as a CC (not merely a to).
   * Laravel: Mail::assertSentTo()->cc(...) inspection.
   */
  assertSentToCc(recipient: AddressLike, matcher?: MailableMatcher): void {
    this.assertIn(this.matchField(this.sent, 'cc', recipient), recipient, matcher, undefined, "cc'd");
  }

  /**
   * Assert no message carried the recipient in its CC list.
   */
  assertNotSentToCc(recipient: AddressLike): void {
    const matching = this.matchField(this.sent, 'cc', recipient);

    if (matching.length > 0) {
      throw new Error(
        `Mail was unexpectedly cc'd to [${normalizeAddress(recipient).address}]: ` +
          `${matching.map((record) => describe(record.mailable)).join(', ')}.`
      );
    }
  }

  /**
   * Assert a message went to the recipient as a BCC.
   */
  assertSentToBcc(recipient: AddressLike, matcher?: MailableMatcher): void {
    this.assertIn(this.matchField(this.sent, 'bcc', recipient), recipient, matcher, undefined, "bcc'd");
  }

  /**
   * Assert no message carried the recipient in its BCC list.
   */
  assertNotSentToBcc(recipient: AddressLike): void {
    const matching = this.matchField(this.sent, 'bcc', recipient);

    if (matching.length > 0) {
      throw new Error(
        `Mail was unexpectedly bcc'd to [${normalizeAddress(recipient).address}]: ` +
          `${matching.map((record) => describe(record.mailable)).join(', ')}.`
      );
    }
  }

  /**
   * Assert a mailable was sent exactly this many times
   * Laravel: Mail::assertSentTimes()
   */
  assertSentTimes(matcher: MailableMatcher, times: number): void {
    const count = this.matching(this.sent, matcher).length;

    if (count !== times) {
      throw new Error(`Expected [${describe(matcher)}] to be sent ${times} time(s), but it was sent ${count} time(s).`);
    }
  }

  /**
   * Assert a message (or queued message) went through the named mailer.
   * The fake records the selection instead of resolving mailers - that
   * is how `Mail.mailer('log')` stays assertable while faking.
   */
  assertSentThrough(
    mailer: string,
    matcher?: MailableMatcher,
    callback?: (mailable: any, recipients: string[]) => boolean
  ): void {
    this.assertMatching(this.through(this.sent, mailer), matcher ?? (() => true), callback, 'sent');
  }

  /**
   * Assert nothing went through the named mailer.
   */
  assertNotSentThrough(mailer: string): void {
    const through = this.through(this.sent, mailer);

    if (through.length > 0) {
      throw new Error(
        `Mail was unexpectedly sent through [${mailer}]: ` +
          `${through.map((record) => describe(record.mailable)).join(', ')}.`
      );
    }
  }

  /**
   * Assert a queued message went through the named mailer.
   */
  assertQueuedThrough(mailer: string, matcher?: MailableMatcher): void {
    this.assertMatching(this.through(this.queued, mailer), matcher ?? (() => true), undefined, 'queued');
  }

  /**
   * Assert nothing was queued through the named mailer.
   */
  assertNotQueuedThrough(mailer: string): void {
    const through = this.through(this.queued, mailer);

    if (through.length > 0) {
      throw new Error(
        `Mail was unexpectedly queued through [${mailer}]: ` +
          `${through.map((record) => describe(record.mailable)).join(', ')}.`
      );
    }
  }

  /**
   * The mailer names selected through mailer(), in order.
   */
  getMailersUsed(): string[] {
    return [...this.mailersUsed];
  }

  /**
   * Assert nothing at all was sent or queued
   * Laravel: Mail::assertNothingSent()
   */
  assertNothingSent(): void {
    if (this.sent.length > 0) {
      throw new Error(`Expected no mail to be sent, but ${this.sent.length} message(s) were.`);
    }
  }

  /**
   * Assert nothing was queued
   * Laravel: Mail::assertNothingQueued()
   */
  assertNothingQueued(): void {
    if (this.queued.length > 0) {
      throw new Error(`Expected no mail to be queued, but ${this.queued.length} message(s) were.`);
    }
  }

  // ==================== Internals ====================

  /**
   * The fluent chain behind to()/cc()/bcc(): collects a PendingMail-
   * shaped bag, records on send/queue/later.
   */
  protected pending(bag: RecipientBag): PendingFakeMail {
    const collect =
      (field: 'to' | 'cc' | 'bcc') =>
      (...recipients: AddressLike[]): PendingFakeMail => {
        bag[field] = [...(bag[field] ?? []), ...recipients];

        return chain;
      };

    const chain: PendingFakeMail = {
      to: collect('to'),
      cc: collect('cc'),
      bcc: collect('bcc'),
      from: (address: AddressLike, name?: string): PendingFakeMail => {
        bag.from = name === undefined ? address : { ...normalizeAddress(address), name };

        return chain;
      },
      replyTo: (address: AddressLike, name?: string): PendingFakeMail => {
        bag.replyTo = name === undefined ? address : { ...normalizeAddress(address), name };

        return chain;
      },
      subject: (subject: string): PendingFakeMail => {
        bag.subject = subject;

        return chain;
      },
      locale: (locale: string): PendingFakeMail => {
        bag.locale = locale;

        return chain;
      },
      send: async (mailable: any): Promise<void> => {
        this.record(this.sent, { mailable, subject: bag.subject, ...this.addressingOfBag(bag) });
      },
      queue: async (mailable: any): Promise<void> => {
        this.record(this.queued, { mailable, subject: bag.subject, ...this.addressingOfBag(bag) });
      },
      later: async (delay: number | Date, mailable: any): Promise<void> => {
        this.record(this.queued, { delay, mailable, subject: bag.subject, ...this.addressingOfBag(bag) });
      },
    };

    return chain;
  }

  /**
   * Store one record, stamping the active mailer name onto it.
   */
  protected record(
    into: SentMail[],
    record: Omit<SentMail, 'recipients'> & { to?: string[]; cc?: string[]; bcc?: string[] }
  ): void {
    const to = record.to ?? [];
    const cc = record.cc ?? [];
    const bcc = record.bcc ?? [];

    into.push({
      ...record,
      recipients: [...to, ...cc, ...bcc],
      ...(this.activeMailer === undefined ? {} : { mailer: this.activeMailer }),
    });

    this.activeMailer = undefined;
  }

  /**
   * Split addressing for a record from a bare recipients input.
   */
  protected addressingOfInput(input: AddressLike | AddressLike[]): { to?: string[]; cc?: string[]; bcc?: string[] } {
    if (input === undefined || input === null) {
      return {};
    }

    if (typeof input === 'object' && !Array.isArray(input) && ('to' in input || 'cc' in input || 'bcc' in input)) {
      return this.addressingOfBag(input as RecipientBag);
    }

    const to = normalizeAddresses(Array.isArray(input) ? input : [input]).map((address) => address.address);

    return to.length > 0 ? { to } : {};
  }

  protected addressingOfBag(bag: RecipientBag): { to?: string[]; cc?: string[]; bcc?: string[]; from?: string } {
    const addresses = (field: 'to' | 'cc' | 'bcc'): string[] | undefined =>
      bag[field]?.length
        ? normalizeAddresses(bag[field] as AddressLike[]).map((address) => address.address)
        : undefined;

    return {
      to: addresses('to'),
      cc: addresses('cc'),
      bcc: addresses('bcc'),
      from: bag.from === undefined ? undefined : normalizeAddress(bag.from).address,
    };
  }

  /**
   * Split addressing for a record from a built MailMessage (raw sends).
   */
  protected addressingOf(message: MailMessage): { to: string[]; cc: string[]; bcc: string[]; from?: string } {
    return {
      to: message.to.map((address) => address.address),
      cc: message.cc.map((address) => address.address),
      bcc: message.bcc.map((address) => address.address),
      from: message.from.length > 0 ? message.from[0].address : undefined,
    };
  }

  /**
   * Sent records addressed to the given recipient (matched
   * case-insensitively against to/cc/bcc as recorded).
   */
  protected sentTo(recipient: AddressLike): SentMail[] {
    return this.matchRecipient(this.sent, recipient);
  }

  protected matchRecipient(records: SentMail[], recipient: AddressLike): SentMail[] {
    const address = normalizeAddress(recipient).address.toLowerCase();

    return records.filter((record) => record.recipients.some((each) => each.toLowerCase() === address));
  }

  /**
   * Records carrying the recipient inside one addressing field.
   */
  protected matchField(records: SentMail[], field: 'cc' | 'bcc', recipient: AddressLike): SentMail[] {
    const address = normalizeAddress(recipient).address.toLowerCase();

    return records.filter((record) => (record[field] ?? []).some((each) => each.toLowerCase() === address));
  }

  /**
   * Records that went through the named mailer.
   */
  protected through(records: SentMail[], mailer: string): SentMail[] {
    return records.filter((record) => record.mailer === mailer);
  }

  protected assertIn(
    matching: SentMail[],
    recipient: AddressLike,
    matcher: MailableMatcher | undefined,
    callback: ((mailable: any) => boolean) | undefined,
    verb: string
  ): void {
    if (matching.length === 0) {
      throw new Error(
        `No mail was ${verb} to [${normalizeAddress(recipient).address}]. Mail sent: ${this.describe(this.sent)}.`
      );
    }

    if (matcher !== undefined) {
      this.assertMatching(matching, matcher, callback as any, verb);
    }
  }

  protected matching(records: SentMail[], matcher: MailableMatcher): SentMail[] {
    return records.filter((record) => mailableMatches(record.mailable, matcher));
  }

  protected assertMatching(
    records: SentMail[],
    matcher: MailableMatcher,
    callback: ((mailable: any, recipients: string[]) => boolean) | undefined,
    verb: string
  ): void {
    const matching = this.matching(records, matcher);

    if (matching.length === 0) {
      throw new Error(`No mail [${describe(matcher)}] was ${verb}.\nMail ${verb}: ${this.describe(records)}.`);
    }

    if (callback && !matching.some((record) => callback(record.mailable, record.recipients))) {
      throw new Error(
        `Mail [${describe(matcher)}] was ${verb} ${matching.length} time(s) but none matched the provided callback.`
      );
    }
  }

  protected assertNotMatching(
    records: SentMail[],
    matcher: MailableMatcher,
    callback: ((mailable: any, recipients: string[]) => boolean) | undefined,
    verb: string
  ): void {
    const matching = this.matching(records, matcher);

    if (matching.length === 0) {
      return;
    }

    if (!callback) {
      throw new Error(`Mail [${describe(matcher)}] was unexpectedly ${verb} ${matching.length} time(s).`);
    }

    if (matching.some((record) => callback(record.mailable, record.recipients))) {
      throw new Error(`Mail [${describe(matcher)}] was unexpectedly ${verb} matching the provided callback.`);
    }
  }

  protected describe(records: SentMail[]): string {
    if (records.length === 0) {
      return 'none';
    }

    return records.map((record) => describe(record.mailable)).join(', ');
  }

  /**
   * Forget every recorded message
   */
  reset(): void {
    this.sent.length = 0;
    this.queued.length = 0;
    this.mailersUsed.length = 0;
    this.activeMailer = undefined;
  }
}

/**
 * Determine whether a recorded mailable matches a name/class/instance/
 * predicate matcher
 */
function mailableMatches(mailable: any, matcher: MailableMatcher): boolean {
  if (typeof matcher === 'function' && matcher.prototype === undefined) {
    return (matcher as (message: any) => boolean)(mailable);
  }

  if (typeof matcher === 'string') {
    return mailable?.constructor?.name === matcher;
  }

  if (typeof matcher === 'function') {
    // a class constructor
    return mailable instanceof matcher;
  }

  // an instance: identity or same class
  return mailable === matcher || mailable?.constructor?.name === matcher.constructor?.name;
}

function describe(matcher: MailableMatcher): string {
  if (typeof matcher === 'string') {
    return matcher;
  }

  if (typeof matcher === 'function') {
    return matcher.name || '<anonymous mail>';
  }

  return matcher?.constructor?.name ?? '<mail>';
}
