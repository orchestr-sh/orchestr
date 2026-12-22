/**
 * MailManager - owns mail configuration and builds mailers from it.
 *
 * Mirrors Laravel's Illuminate\Mail\MailManager (over the same Manager
 * pattern as QueueManager/FilesystemManager): a default mailer plus any
 * number of named ones, each assembled from its `mail.mailers.*` entry
 * through a registered transport factory - log, array, smtp, sendmail,
 * ses, postmark, resend, failover, roundrobin and anything the app
 * registers itself. Callers keep talking to the manager -
 * `mail()->to(...)->send(...)` resolves the default mailer behind it -
 * so switching transports is a config change, not a code change.
 *
 * @example
 * ```typescript
 * const manager = new MailManager({ default: 'array', mailers: { array: { transport: 'array' } } });
 *
 * await manager.send(new WelcomeMail(user)); // through the array mailer
 * ```
 */

import type { Container } from '@/Container/Container';
import type { Disk } from '@/Filesystem/Contracts/Disk';
import type { FilesystemManager } from '@/Filesystem/FilesystemManager';
import type { QueueDispatcherLike } from '@/Mail/Contracts/QueueDispatcher';
import type { MailerConfig, Transport } from '@/Mail/Contracts/Transport';
import type { RecipientsInput } from '@/Mail/Mailer';
import type { AddressLike, MailAddress } from '@/Mail/MailMessage';
import type { MailableLike } from '@/Mail/MessageRenderer';
import type { PendingMail } from '@/Mail/PendingMail';
import type { MailHttpLike } from '@/Mail/Transports/MailHttpClient';
import type { ViewFactory } from '@/View/ViewFactory';
import { Mailer } from '@/Mail/Mailer';
import { normalizeAddress } from '@/Mail/MailMessage';
import { MessageRenderer } from '@/Mail/MessageRenderer';
import { ArrayTransport } from '@/Mail/Transports/ArrayTransport';
import { FailoverTransport } from '@/Mail/Transports/FailoverTransport';
import { LogTransport } from '@/Mail/Transports/LogTransport';
import { fetchMailHttp } from '@/Mail/Transports/MailHttpClient';
import { PostmarkTransport } from '@/Mail/Transports/PostmarkTransport';
import { ResendTransport } from '@/Mail/Transports/ResendTransport';
import { RoundRobinTransport } from '@/Mail/Transports/RoundRobinTransport';
import { SendmailTransport } from '@/Mail/Transports/SendmailTransport';
import { SesTransport } from '@/Mail/Transports/SesTransport';
import { SmtpTransport } from '@/Mail/Transports/SmtpTransport';

/**
 * A transport driver factory, as registered with
 * `registerTransport()` / `extend()`.
 */
export type TransportFactory = (config: MailerConfig, name: string) => Transport;

export interface MailFromConfig {
  address: string;
  name?: string;
}

export interface MailConfig {
  /** Default mailer name */
  default: string;

  /** The application's "from" address */
  from: MailFromConfig;

  /** The application's default reply-to address (fallback for mailers) */
  replyTo?: MailFromConfig;

  /** Global redirect address: every message goes here instead (development) */
  to?: MailFromConfig;

  /** Mailer definitions keyed by mailer name */
  mailers: Record<string, MailerConfig>;

  /** Where `attachFromStorage()` reads from by default */
  attachments?: { disk?: string };
}

/**
 * Default configuration merged under whatever the app provides,
 * mirroring Laravel's config/mail.php mailer table. The default mailer
 * is `log`: visible in development, and never silently swallows or
 * externally delivers a message. Mailers whose transport needs
 * credentials (`ses`, `postmark`, `resend`) are declared but stay
 * unconfigured until the app fills them in - they fail at resolution,
 * never at boot.
 */
export const MAIL_DEFAULTS: MailConfig = {
  default: 'log',
  from: { address: 'hello@orchestr.test', name: 'Orchestr' },
  mailers: {
    smtp: { transport: 'smtp', host: 'localhost', port: 25 },
    sendmail: { transport: 'sendmail' },
    log: { transport: 'log' },
    array: { transport: 'array' },
    ses: { transport: 'ses' },
    postmark: { transport: 'postmark' },
    resend: { transport: 'resend' },
    failover: { transport: 'failover', mailers: ['smtp', 'log'] },
  },
};

export class MailManager {
  public readonly config: MailConfig;

  /**
   * Lazily built mailers, keyed by mailer name
   */
  protected mailers: Map<string, Mailer> = new Map();

  /**
   * Registered transport factories
   */
  protected transports: Map<string, TransportFactory> = new Map();

  constructor(
    config: Partial<MailConfig> = {},
    protected container?: Container
  ) {
    this.config = {
      default: config.default ?? MAIL_DEFAULTS.default,
      from: { ...MAIL_DEFAULTS.from, ...(config.from ?? {}) },
      replyTo: config.replyTo,
      to: config.to,
      mailers: { ...MAIL_DEFAULTS.mailers, ...(config.mailers ?? {}) },
      attachments: config.attachments,
    };

    // Built-in transports, in the order Laravel's mailers table lists
    // them. Like FilesystemManager's drivers, they belong to the
    // manager; the service provider only supplies configuration.
    this.registerTransport('log', (config: MailerConfig) => new LogTransport({ path: config.path }));

    this.registerTransport('array', () => new ArrayTransport());

    // nodemailer is an optional peer dependency; the transport only
    // imports (and therefore only requires) it when an SMTP mailer is
    // actually used. `client` is the injection seam for custom
    // connections and tests.
    this.registerTransport('smtp', (config: MailerConfig) => new SmtpTransport(config, config.client));

    // A local MTA: binary (config path), argv passed safely (no shell),
    // serialized message piped to stdin. `runner` replaces the spawn
    // boundary for tests and exotic hosts.
    this.registerTransport('sendmail', (config: MailerConfig) => new SendmailTransport(config));

    // HTTP-API transports (ses, postmark, resend). Missing credentials
    // fail here - at mailer resolution, not at boot - and each accepts
    // an injected client for SDK-shaped injection and tests.
    this.registerTransport('ses', (config: MailerConfig) => new SesTransport(config, this.resolveHttp(config)));

    this.registerTransport(
      'postmark',
      (config: MailerConfig) => new PostmarkTransport(config, this.resolveHttp(config))
    );

    this.registerTransport('resend', (config: MailerConfig) => new ResendTransport(config, this.resolveHttp(config)));

    // Failover and round-robin assemble their siblings from the mailer
    // names in their config through this same manager.
    this.registerTransport(
      'failover',
      (config: MailerConfig) => new FailoverTransport(this.namedTransports(config, 'failover'))
    );

    this.registerTransport(
      'roundrobin',
      (config: MailerConfig) => new RoundRobinTransport(this.namedTransports(config, 'roundrobin'))
    );
  }

  /**
   * Register a transport factory under a driver name.
   * Laravel: MailManager::extend() (via the TransportManager)
   */
  registerTransport(name: string, factory: TransportFactory): void {
    this.transports.set(name, factory);

    // Replace any mailer already built from the previous definition.
    for (const [mailerName, mailer] of this.mailers) {
      if ((this.config.mailers[mailerName]?.transport ?? this.config.mailers[mailerName]?.driver) === name) {
        this.mailers.delete(mailerName);
      }
    }
  }

  /**
   * Alias of registerTransport, mirroring Cache/Filesystem managers.
   * Laravel: Manager::extend()
   */
  extend(name: string, factory: TransportFactory): this {
    this.registerTransport(name, factory);

    return this;
  }

  /**
   * Resolve a mailer by name, defaulting to `mail.default`.
   * Laravel: MailManager::mailer()
   */
  mailer(name?: string): Mailer {
    const mailerName = name ?? this.config.default;

    const cached = this.mailers.get(mailerName);

    if (cached) {
      return cached;
    }

    const mailer = this.createMailer(mailerName);
    this.mailers.set(mailerName, mailer);

    return mailer;
  }

  /**
   * The transport behind a mailer - Laravel: MailManager::transport().
   */
  transport(name?: string): Transport {
    return this.mailer(name).getTransport();
  }

  /**
   * The default mailer name.
   * Laravel: MailManager::getDefaultDriver()
   */
  getDefaultMailer(): string {
    return this.config.default;
  }

  /**
   * Set the default mailer name.
   */
  setDefaultMailer(name: string): void {
    this.config.default = name;
  }

  /**
   * All configured mailer names.
   */
  getMailers(): string[] {
    return Object.keys(this.config.mailers);
  }

  /**
   * Forget a built mailer (its transport stays as the driver left it).
   * Laravel: MailManager::disconnect()
   */
  disconnect(name?: string): void {
    this.purge(name);
  }

  /**
   * Remove a mailer from the cache so the next resolution rebuilds it
   * from the current configuration.
   * Laravel: MailManager::purge()
   */
  purge(name?: string): void {
    this.mailers.delete(name ?? this.config.default);
  }

  /**
   * Forget every built mailer.
   * Laravel: MailManager::forgetMailers()
   */
  forgetMailers(): this {
    this.mailers.clear();

    return this;
  }

  // ==================== Default-mailer delegation ====================
  // Laravel's MailManager forwards every mailer method to the default
  // mailer through __call; the same surface is spelled out here.

  /**
   * Begin a send to the given recipients using the default mailer.
   * Laravel: Mail::to()
   */
  to(...recipients: Array<AddressLike | AddressLike[]>): PendingMail {
    return this.mailer().to(...recipients);
  }

  /**
   * Send a mailable through the default mailer.
   * Laravel: Mail::send()
   */
  send(mailable: MailableLike, recipients?: RecipientsInput): Promise<void> {
    return this.mailer().send(mailable, recipients);
  }

  /**
   * Queue a mailable on the default mailer.
   * Laravel: Mail::queue()
   */
  queue(mailable: MailableLike, recipients?: RecipientsInput): Promise<string> {
    return this.mailer().queue(mailable, recipients);
  }

  /**
   * Queue a mailable with a delay on the default mailer.
   * Laravel: Mail::later()
   */
  later(delay: number | Date, mailable: MailableLike, recipients?: RecipientsInput): Promise<string> {
    return this.mailer().later(delay, mailable, recipients);
  }

  /**
   * Send a raw message through the default mailer.
   * Laravel: Mail::raw()
   */
  raw(subject: string, html?: string | ((message: any) => any), callback?: (message: any) => any): Promise<void> {
    return this.mailer().raw(subject, html, callback);
  }

  /**
   * Send raw HTML through the default mailer.
   * Laravel: Mail::html()
   */
  html(html: string, callback?: (message: any) => any): Promise<void> {
    return this.mailer().html(html, callback);
  }

  /**
   * Send raw text through the default mailer.
   * Laravel: Mail::text()
   */
  text(text: string, callback?: (message: any) => any): Promise<void> {
    return this.mailer().text(text, callback);
  }

  /**
   * Begin a send with cc recipients collected first.
   * Laravel: Mail::cc()
   */
  cc(...recipients: Array<AddressLike | AddressLike[]>): PendingMail {
    return this.mailer().cc(...recipients);
  }

  /**
   * Begin a send with bcc recipients collected first.
   * Laravel: Mail::bcc()
   */
  bcc(...recipients: Array<AddressLike | AddressLike[]>): PendingMail {
    return this.mailer().bcc(...recipients);
  }

  /**
   * Alias of text() on the default mailer.
   * Laravel: Mail::plain()
   */
  plain(text: string, callback?: (message: any) => any): Promise<void> {
    return this.mailer().plain(text, callback);
  }

  /**
   * Redirect every message through the default mailer to one address.
   * Laravel: Mail::alwaysTo()
   */
  alwaysTo(address: AddressLike, name?: string): void {
    this.mailer().alwaysTo(address, name);
  }

  /**
   * Force the sender of every message through the default mailer.
   * Laravel: Mail::alwaysFrom()
   */
  alwaysFrom(address: AddressLike, name?: string): void {
    this.mailer().alwaysFrom(address, name);
  }

  /**
   * Force the reply-to of every message through the default mailer.
   * Laravel: Mail::alwaysReplyTo()
   */
  alwaysReplyTo(address: AddressLike, name?: string): void {
    this.mailer().alwaysReplyTo(address, name);
  }

  // ==================== Internals ====================

  /**
   * Build a mailer from its `mail.mailers.*` entry.
   */
  protected createMailer(name: string): Mailer {
    const config = this.config.mailers[name];

    if (!config) {
      throw new Error(`Mail mailer [${name}] not configured.`);
    }

    const transportName = config.transport ?? config.driver ?? name;

    const factory = this.transports.get(transportName);

    if (!factory) {
      throw new Error(
        `Mail transport [${transportName}] not registered. Available transports: ${Array.from(this.transports.keys()).join(', ')}`
      );
    }

    const transport = factory(config, name);

    // Per-mailer envelope addresses, falling back to the global ones
    // (Laravel's setGlobalAddress pass: `from`/`replyTo`/`to` keys).
    const from = this.addressFrom(config.from) ?? this.defaultFrom();
    const replyTo = this.addressFrom(config.replyTo ?? config.reply_to) ?? this.defaultReplyTo();

    const mailer = new Mailer(transport, this.createRenderer(from, replyTo), {
      name,
      from,
      queue: () => this.resolveQueue(),
      events: () => this.resolveEvents(),
      translator: () => this.resolveTranslator(),
    });

    // A mailer-level (or global `mail.to`) redirect - Laravel's global
    // "to" address, applied per mailer.
    const redirect = this.addressFrom(config.to ?? this.config.to);

    if (redirect) {
      mailer.alwaysTo(redirect.address, redirect.name);
    }

    return mailer;
  }

  /**
   * Transports named by a failover/roundrobin `mailers` config entry,
   * resolved through this manager. Validated at resolution: an unknown
   * mailer name or an empty list fails clearly here, never at boot.
   */
  protected namedTransports(config: MailerConfig, label: string): Transport[] {
    if (config.mailers === undefined || !Array.isArray(config.mailers)) {
      throw new Error(`The ${label} mail transport requires a mailers array.`);
    }

    if (config.mailers.length === 0) {
      throw new Error(`The ${label} mail transport requires at least one mailer.`);
    }

    return config.mailers.map((name: string) => this.transport(name));
  }

  /**
   * The HTTP client for the API transports: an injected `http` config
   * key first, then the container's Http factory (so `Http.fake()`
   * records these requests), then a bare fetch adapter.
   */
  protected resolveHttp(config?: MailerConfig): MailHttpLike {
    return config?.http ?? this.resolveService<MailHttpLike>('http') ?? fetchMailHttp();
  }

  /**
   * A configured `{ address, name }` bag as a message address, when it
   * carries an address at all.
   */
  protected addressFrom(value: unknown): MailAddress | undefined {
    if (value && typeof value === 'object' && 'address' in value && (value as MailFromConfig).address) {
      return normalizeAddress(value as AddressLike);
    }

    return undefined;
  }

  /**
   * The configured reply-to, when `mail.replyTo` carries an address.
   */
  protected defaultReplyTo(): MailAddress | undefined {
    return this.addressFrom(this.config.replyTo);
  }

  /**
   * The configured sender, when `mail.from` carries an address.
   */
  protected defaultFrom(): MailAddress | undefined {
    return this.addressFrom(this.config.from);
  }

  /**
   * One renderer configuration for every mailer this manager builds;
   * its dependencies (views, disks, default from) are resolved lazily so
   * registration order does not matter (DRY: one renderer path). The
   * sender and reply-to fallbacks are the mailer's own resolved values.
   */
  protected createRenderer(from?: MailAddress, replyTo?: MailAddress): MessageRenderer {
    return new MessageRenderer({
      views: () => this.resolveViews(),
      disks: (disk?: string) => this.resolveDisk(disk),
      from,
      replyTo,
      attachmentDisk: this.config.attachments?.disk,
    });
  }

  /**
   * The registered view factory, or null when no view layer exists.
   */
  protected resolveViews(): ViewFactory | null {
    return this.resolveService<ViewFactory>('view');
  }

  /**
   * The registered event dispatcher for MessageSending et al., or null.
   */
  protected resolveEvents(): any {
    return this.resolveService('events');
  }

  /**
   * The registered translator, for mailable locale swaps, or null.
   */
  protected resolveTranslator(): any {
    return this.resolveService('translator');
  }

  /**
   * A storage disk for attachment reads, or null when the filesystem
   * layer is not registered.
   */
  protected resolveDisk(disk?: string): Disk | null {
    const manager = this.resolveService<FilesystemManager>('filesystem');

    if (!manager) {
      return null;
    }

    return manager.disk(disk);
  }

  /**
   * The queue manager for `queue()`/`later()` delivery, or null.
   */
  protected resolveQueue(): QueueDispatcherLike | null {
    return this.resolveService<QueueDispatcherLike>('queue');
  }

  /**
   * Read a service from the container without making the mail subsystem
   * depend on when - or whether - the owning provider registered it.
   */
  protected resolveService<T>(binding: string): T | null {
    if (!this.container || !this.container.bound(binding)) {
      return null;
    }

    try {
      return this.container.make<T>(binding);
    } catch {
      return null;
    }
  }
}
