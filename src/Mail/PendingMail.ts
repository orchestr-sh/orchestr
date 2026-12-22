/**
 * PendingMail - the fluent `Mail::to(...)->send(...)` builder.
 *
 * Mirrors Laravel's Illuminate\Mail\PendingMail: collect the addressing
 * and per-send envelope choices for one send, then hand the mailable to
 * the mailer with them. `locale()` follows Laravel (it fills the
 * mailable); `from()`, `replyTo()` and `subject()` are the send-time
 * envelope overrides, applied after the mailable renders.
 */

import type { Mailer } from '@/Mail/Mailer';
import type { RecipientBag } from '@/Mail/Mailer';
import type { AddressLike } from '@/Mail/MailMessage';

export class PendingMail {
  protected toList: AddressLike[] = [];
  protected ccList: AddressLike[] = [];
  protected bccList: AddressLike[] = [];
  protected fromAddress?: AddressLike;
  protected replyToAddress?: AddressLike;
  protected subjectLine?: string;
  protected messageLocale?: string;

  constructor(protected mailer: Mailer) {}

  /**
   * Add (primary) recipients.
   * Laravel: PendingMail::to()
   */
  to(...recipients: Array<AddressLike | AddressLike[]>): this {
    this.toList.push(...recipients.flat());

    return this;
  }

  /**
   * Add CC recipients.
   * Laravel: PendingMail::cc()
   */
  cc(...recipients: Array<AddressLike | AddressLike[]>): this {
    this.ccList.push(...recipients.flat());

    return this;
  }

  /**
   * Add BCC recipients.
   * Laravel: PendingMail::bcc()
   */
  bcc(...recipients: Array<AddressLike | AddressLike[]>): this {
    this.bccList.push(...recipients.flat());

    return this;
  }

  /**
   * Override the sender for this send.
   * Laravel: PendingMail::from()
   */
  from(address: AddressLike, name?: string): this {
    this.fromAddress = name === undefined ? address : { ...asAddressObject(address), name };

    return this;
  }

  /**
   * Override the reply-to address(es) for this send.
   * Laravel: PendingMail::replyTo()
   */
  replyTo(address: AddressLike, name?: string): this {
    this.replyToAddress = name === undefined ? address : { ...asAddressObject(address), name };

    return this;
  }

  /**
   * Override the subject line for this send.
   * Laravel: PendingMail::subject()
   */
  subject(subject: string): this {
    this.subjectLine = subject;

    return this;
  }

  /**
   * Render this send in the given locale, whatever the app's own.
   * Laravel: PendingMail::locale()
   */
  locale(locale: string): this {
    this.messageLocale = locale;

    return this;
  }

  /**
   * Send the mailable now.
   * Laravel: PendingMail::send()
   */
  async send(mailable: any): Promise<void> {
    await this.mailer.send(mailable, this.addressing());
  }

  /**
   * Queue the mailable on the configured queue connection.
   * Laravel: PendingMail::queue()
   */
  async queue(mailable: any): Promise<string> {
    return this.mailer.queue(mailable, this.addressing());
  }

  /**
   * Queue the mailable with a delay.
   * Laravel: PendingMail::later()
   */
  async later(delay: number | Date, mailable: any): Promise<string> {
    return this.mailer.later(delay, mailable, this.addressing());
  }

  /**
   * The collected addressing and envelope choices as an explicit bag.
   */
  addressing(): RecipientBag {
    const bag: RecipientBag = {};

    if (this.toList.length > 0) {
      bag.to = this.toList;
    }

    if (this.ccList.length > 0) {
      bag.cc = this.ccList;
    }

    if (this.bccList.length > 0) {
      bag.bcc = this.bccList;
    }

    if (this.fromAddress !== undefined) {
      bag.from = this.fromAddress;
    }

    if (this.replyToAddress !== undefined) {
      bag.replyTo = this.replyToAddress;
    }

    if (this.subjectLine !== undefined) {
      bag.subject = this.subjectLine;
    }

    if (this.messageLocale !== undefined) {
      bag.locale = this.messageLocale;
    }

    return bag;
  }
}

/**
 * Widen any accepted address shape onto an object so a display name can
 * be attached without losing a bare string's address.
 */
function asAddressObject(address: AddressLike): { address: string; name?: string } {
  if (typeof address === 'string') {
    return { address };
  }

  if ('address' in address) {
    return { address: address.address, name: address.name };
  }

  return { address: address.email, name: address.name };
}
