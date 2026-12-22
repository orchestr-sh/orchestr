/**
 * Mailer - sends messages through a Transport.
 *
 * Mirrors Laravel's Illuminate\Mail\Mailer. The mailer is deliberately
 * thin: rendering is the MessageRenderer's job, transport choice is the
 * MailManager's job (SRP). What stays here is orchestration - render,
 * add addressing, apply the mailer's `always` overrides, fire
 * MessageSending/MessageSent/MessageFailed around delivery. It also owns
 * the fluent `to()/cc()/bcc()` entry points, the raw `raw/html/text/
 * plain` helpers, and queueing via SendQueuedMailable.
 *
 * @example
 * ```typescript
 * const mailer = new Mailer(new ArrayTransport(), renderer);
 *
 * await mailer.to('ada@example.com').send(new WelcomeMail(user));
 * await mailer.send(new InvoiceMail(invoice)); // recipients live on the mailable
 * mailer.alwaysTo('devmail@example.com'); // development: everyone sees one inbox
 * ```
 */

import type { QueueDispatcherLike } from '@/Mail/Contracts/QueueDispatcher';
import type { Transport } from '@/Mail/Contracts/Transport';
import type { AddressLike, MailAddress } from '@/Mail/MailMessage';
import type { MailableLike, MessageRenderer } from '@/Mail/MessageRenderer';
import { MessageFailed } from '@/Mail/Events/MessageFailed';
import { MessageSending } from '@/Mail/Events/MessageSending';
import { MessageSent } from '@/Mail/Events/MessageSent';
import { MailMessage, normalizeAddresses } from '@/Mail/MailMessage';
import { PendingMail } from '@/Mail/PendingMail';
import { SendQueuedMailable } from '@/Mail/SendQueuedMailable';

/**
 * Extra addressing and envelope choices applied at send time - either a
 * plain recipient list or an explicit bag as built by PendingMail.
 */
export interface RecipientBag {
  to?: AddressLike[];
  cc?: AddressLike[];
  bcc?: AddressLike[];

  /** Replace the sender for this send. */
  from?: AddressLike;

  /** Replace the reply-to address(es) for this send. */
  replyTo?: AddressLike | AddressLike[];

  /** Override the subject line for this send. */
  subject?: string;

  /** Render this send in the given locale (Laravel's PendingMail::locale). */
  locale?: string;
}

export type RecipientsInput = AddressLike | AddressLike[] | RecipientBag;

/**
 * Structural view of the event subsystem (mirrors the notification
 * sender's): a missing or faked dispatcher simply does not resolve, and
 * dispatchers without `until` degrade to plain dispatch (no cancellation).
 */
export interface MailEventDispatcherLike {
  dispatch(event: unknown, payload?: any[], halt?: boolean): Promise<unknown> | unknown;
  until?(event: unknown, payload?: any[]): Promise<any> | any;
}

/**
 * Structural view of the translator, for mailable locale swaps.
 */
export interface MailTranslatorLike {
  getLocale?(): string;
  setLocale(locale: string): void;
}

export interface MailerOptions {
  /**
   * Mailer name as configured under `mail.mailers` (for error messages).
   */
  name?: string;

  /**
   * Default sender for messages that do not set one themselves - raw
   * sends skip the renderer, so the mailer applies it here (the
   * renderer covers mailables from the same config value).
   */
  from?: MailAddress;

  /**
   * Lazily resolve the queue manager so `queue()`/`later()` can dispatch
   * SendQueuedMailable jobs. Absent means queueing is unavailable.
   */
  queue?: () => QueueDispatcherLike | null;

  /**
   * Lazily resolve the event dispatcher (the `events` container binding)
   * for MessageSending / MessageSent / MessageFailed.
   */
  events?: () => MailEventDispatcherLike | null;

  /**
   * Lazily resolve the translator, used to render mailables in their
   * declared locale.
   */
  translator?: () => MailTranslatorLike | null;
}

/** A per-mailer callback run against every outgoing message. */
export type AlwaysCallback = (message: MailMessage, mailable: any) => any;

/**
 * Distinguish the explicit address bag from a single address object
 * (`{ address, name }`) or `{ email, name }`.
 */
function isRecipientBag(input: object): input is RecipientBag {
  return 'to' in input || 'cc' in input || 'bcc' in input || 'subject' in input || 'locale' in input;
}

function asBag(input?: RecipientsInput): RecipientBag {
  if (input === undefined || input === null) {
    return {};
  }

  if (typeof input === 'object' && !Array.isArray(input) && isRecipientBag(input)) {
    return input;
  }

  const list = (Array.isArray(input) ? input : [input]) as AddressLike[];

  return list.length > 0 ? { to: list } : {};
}

export class Mailer {
  /**
   * "Always" overrides - every message delivered through this mailer
   * gets these applied, the Laravel mailer's global addresses.
   */
  protected _alwaysFrom: MailAddress | null = null;

  protected _alwaysTo: MailAddress | null = null;

  protected _alwaysReplyTo: MailAddress | null = null;

  protected _alwaysCallbacks: AlwaysCallback[] = [];

  constructor(
    protected transport: Transport,
    protected renderer: MessageRenderer,
    protected options: MailerOptions = {}
  ) {}

  /**
   * The name of this mailer (`mail.mailers` key), if it was built with one.
   */
  getName(): string | undefined {
    return this.options.name;
  }

  /**
   * The transport behind this mailer - where messages actually go.
   * Laravel: Mailer::getSymfonyTransport()
   */
  getTransport(): Transport {
    return this.transport;
  }

  /**
   * The renderer that turns mailables into messages.
   */
  getRenderer(): MessageRenderer {
    return this.renderer;
  }

  // ==================== Fluent entry points ====================

  /**
   * Start a pending send to the given recipients.
   * Laravel: Mailer::to()
   */
  to(...recipients: Array<AddressLike | AddressLike[]>): PendingMail {
    const pending = new PendingMail(this);

    return pending.to(...recipients);
  }

  /**
   * Start a pending send with CC recipients collected first.
   * Laravel: Mailer::cc()
   */
  cc(...recipients: Array<AddressLike | AddressLike[]>): PendingMail {
    const pending = new PendingMail(this);

    return pending.cc(...recipients);
  }

  /**
   * Start a pending send with BCC recipients collected first.
   * Laravel: Mailer::bcc()
   */
  bcc(...recipients: Array<AddressLike | AddressLike[]>): PendingMail {
    const pending = new PendingMail(this);

    return pending.bcc(...recipients);
  }

  // ==================== Global ("always") addresses ====================

  /**
   * Force every message through this mailer to come from one address -
   * the unified sender (or the dev mailbox's return path).
   * Laravel: Mailer::alwaysFrom()
   */
  alwaysFrom(address: AddressLike, name?: string): void {
    this._alwaysFrom = normalizeAddresses([address])[0];

    if (name !== undefined) {
      this._alwaysFrom.name = name;
    }
  }

  /**
   * Redirect every message through this mailer to one address: the
   * original to/cc/bcc lists move to X-Original-* headers so nothing is
   * lost, then only the always-address is delivered to.
   * Laravel: Mailer::alwaysTo()
   */
  alwaysTo(address: AddressLike, name?: string): void {
    this._alwaysTo = normalizeAddresses([address])[0];

    if (name !== undefined) {
      this._alwaysTo.name = name;
    }
  }

  /**
   * Force the reply-to of every message through this mailer.
   * Laravel: Mailer::alwaysReplyTo()
   */
  alwaysReplyTo(address: AddressLike, name?: string): void {
    this._alwaysReplyTo = normalizeAddresses([address])[0];

    if (name !== undefined) {
      this._alwaysReplyTo.name = name;
    }
  }

  /**
   * Register a per-mailer callback run against every message right
   * before delivery - the escape hatch the always* helpers are built
   * from in spirit (they are applied first, in that order).
   * Laravel: Mailer::always()
   */
  always(callback: AlwaysCallback): void {
    this._alwaysCallbacks.push(callback);
  }

  // ==================== Sending ====================

  /**
   * Render and deliver a mailable, optionally adding recipients and a
   * pre-delivery callback at send time.
   * Laravel: Mailer::send()
   */
  async send(
    mailable: MailableLike,
    recipients?: RecipientsInput,
    callback?: (message: MailMessage) => any
  ): Promise<void> {
    const bag = asBag(recipients);
    const message = await this.withLocale(this.resolveLocale(bag, mailable), () => this.renderer.render(mailable));

    this.applyAddressing(message, bag);

    if (callback) {
      await callback(message);
    }

    await this.deliver(message, mailable);
  }

  /**
   * Queue a mailable for delivery by a worker.
   * Laravel: Mailer::queue()
   */
  async queue(mailable: MailableLike, recipients?: RecipientsInput): Promise<string> {
    const job = new SendQueuedMailable(this, mailable, recipients);

    return this.queueManager().dispatch(job);
  }

  /**
   * Queue a mailable with a delay (seconds or an absolute Date).
   * Laravel: Mailer::later()
   */
  async later(delay: number | Date, mailable: MailableLike, recipients?: RecipientsInput): Promise<string> {
    const job = new SendQueuedMailable(this, mailable, recipients);

    job.delay = delay;

    return this.queueManager().dispatch(job);
  }

  /**
   * Send a raw message: a subject plus an HTML body (string, or built by
   * a callback handed the MailMessage).
   * Laravel: Mailer::raw()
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

    await this.deliver(message);
  }

  /**
   * Send a raw HTML string.
   * Laravel: Mailer::html()
   */
  async html(html: string, callback?: (message: MailMessage) => any): Promise<void> {
    await this.raw('', html, callback);
  }

  /**
   * Send a raw plain-text string.
   * Laravel: Mailer::text()
   */
  async text(text: string, callback?: (message: MailMessage) => any): Promise<void> {
    const message = new MailMessage();

    message.text = text;

    if (callback) {
      await callback(message);
    }

    await this.deliver(message);
  }

  /**
   * Alias of text() - Laravel's `plain` naming for the text-only form.
   * Laravel: Mailer::plain()
   */
  async plain(text: string, callback?: (message: MailMessage) => any): Promise<void> {
    await this.text(text, callback);
  }

  /**
   * Report a delivery failure that happened outside the mailer itself -
   * the queue path calls this when a SendQueuedMailable job fails
   * before (or apart from) delivery, so failures always arrive as a
   * MessageFailed event rather than only as a thrown error.
   */
  async fail(mailable: MailableLike, recipients?: RecipientsInput, error?: unknown): Promise<void> {
    const bag = asBag(recipients);
    const addresses = [...(bag.to ?? []), ...(bag.cc ?? []), ...(bag.bcc ?? [])];

    // Without send-time addressing the mailable's own declared
    // recipients (fluent getters or legacy properties) are the best
    // description of who did not get the mail.
    const readList = (value: any): any[] => {
      const resolved = typeof value === 'function' ? value.call(mailable) : value;

      return Array.isArray(resolved) ? resolved : resolved === undefined || resolved === null ? [] : [resolved];
    };

    const fallback =
      addresses.length === 0 && mailable
        ? [...readList(mailable.to), ...readList(mailable.cc), ...readList(mailable.bcc)]
        : addresses;

    const failed = normalizeAddresses(fallback).map((address) => address.address);

    MessageFailed.markReported(error);

    await this.fireEvent(new MessageFailed(failed, null, mailable, error));
  }

  /**
   * The single exit point: fill in the configured sender when the
   * message carries none, apply the mailer's always* overrides and
   * callbacks, then fire MessageSending around the actual delivery
   * (DRY - every send path converges here).
   */
  protected async deliver(message: MailMessage, mailable: any = null): Promise<void> {
    if (message.from.length === 0 && this.options.from) {
      message.addFrom(this.options.from);
    }

    this.applyAlways(message);

    for (const callback of this._alwaysCallbacks) {
      await callback(message, mailable);
    }

    if ((await this.fireUntil(new MessageSending(message, mailable))) === false) {
      return;
    }

    try {
      await this.transport.send(message);
    } catch (error) {
      MessageFailed.markReported(error);

      await this.fireEvent(
        new MessageFailed(
          message.recipients().map((address) => address.address),
          message,
          mailable,
          error
        )
      );

      throw error;
    }

    await this.fireEvent(new MessageSent(message, mailable));
  }

  /**
   * Apply the always* overrides: forced sender/reply-to, and the
   * recipient redirect that parks the original addressing in
   * X-Original-* headers before replacing it.
   */
  protected applyAlways(message: MailMessage): void {
    if (this._alwaysFrom) {
      message.from = [{ ...this._alwaysFrom }];
    }

    if (this._alwaysReplyTo) {
      message.replyTo = [{ ...this._alwaysReplyTo }];
    }

    if (this._alwaysTo) {
      if (message.to.length > 0) {
        message.withHeader('X-Original-To', message.to.map((address) => address.address).join(', '));
      }

      if (message.cc.length > 0) {
        message.withHeader('X-Original-Cc', message.cc.map((address) => address.address).join(', '));
      }

      if (message.bcc.length > 0) {
        message.withHeader('X-Original-Bcc', message.bcc.map((address) => address.address).join(', '));
      }

      message.to = [{ ...this._alwaysTo }];
      message.cc = [];
      message.bcc = [];
    }
  }

  /**
   * Address a rendered message with the send-time bag: recipients are
   * appended, from/replyTo/subject override what the mailable declared.
   */
  protected applyAddressing(message: MailMessage, bag: RecipientBag): void {
    if (bag.to?.length) {
      message.addTo(...normalizeAddresses(bag.to));
    }

    if (bag.cc?.length) {
      message.addCc(...normalizeAddresses(bag.cc));
    }

    if (bag.bcc?.length) {
      message.addBcc(...normalizeAddresses(bag.bcc));
    }

    if (bag.from !== undefined) {
      message.from = normalizeAddresses([bag.from]);
    }

    if (bag.replyTo !== undefined) {
      message.replyTo = normalizeAddresses(Array.isArray(bag.replyTo) ? bag.replyTo : [bag.replyTo]);
    }

    if (bag.subject !== undefined) {
      message.subject = bag.subject;
    }
  }

  /**
   * The locale a send renders in: the explicit bag wins, then the
   * mailable's own declaration.
   */
  protected resolveLocale(bag: RecipientBag, mailable: any): string | undefined {
    if (bag.locale !== undefined) {
      return bag.locale;
    }

    if (mailable && typeof mailable.locale === 'function') {
      return mailable.locale();
    }

    return mailable?.locale;
  }

  /**
   * Laravel's Mailable::withLocale: swap the translator for the render,
   * swap it back afterwards, view translations included.
   */
  protected async withLocale(locale: string | undefined, render: () => Promise<MailMessage>): Promise<MailMessage> {
    const translator = locale ? this.options.translator?.() : null;

    if (!locale || !translator) {
      return render();
    }

    const previous = translator.getLocale?.();

    try {
      translator.setLocale(locale);

      return await render();
    } finally {
      if (previous !== undefined) {
        translator.setLocale(previous);
      }
    }
  }

  /**
   * Fire an event through the event subsystem when one is registered;
   * absence of a dispatcher is not an error.
   */
  protected async fireEvent(event: unknown): Promise<void> {
    const dispatcher = this.options.events?.();

    if (!dispatcher) {
      return;
    }

    await dispatcher.dispatch(event);
  }

  /**
   * Dispatch until a listener answers - Laravel's `until` semantics, and
   * precisely how a MessageSending listener cancels a send: return false.
   */
  protected async fireUntil(event: unknown): Promise<any> {
    const dispatcher = this.options.events?.();

    if (!dispatcher) {
      return null;
    }

    if (typeof dispatcher.until !== 'function') {
      await dispatcher.dispatch(event);

      return null;
    }

    return await dispatcher.until(event);
  }

  /**
   * Resolve the queue manager for queued delivery, failing loudly when
   * mail queueing is not wired up.
   */
  protected queueManager(): QueueDispatcherLike {
    const manager = this.options.queue?.();

    if (!manager) {
      throw new Error(
        'Queueing mail requires the queue subsystem. Register the QueueServiceProvider first, ' +
          'or send the message synchronously with send().'
      );
    }

    return manager;
  }
}
