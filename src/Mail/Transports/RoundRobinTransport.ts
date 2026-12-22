/**
 * RoundRobinTransport - rotates deliveries across a list of transports,
 * one step per message.
 *
 * Where failover keeps hitting the first healthy transport, round-robin
 * spreads load: message N goes to transport N mod count, deterministically,
 * so a fleet of SMTP relays or a mix of providers sees an even split. The
 * cursor advances with every attempt, including failed ones; when a
 * transport rejects, the remaining transports get one turn each in
 * rotation order before the failure surfaces (Laravel reaches for
 * Symfony's RoundRobinTransport here - this port mirrors the rotation
 * without the cache-backed failure cooldown, matching FailoverTransport
 * above, SRP).
 */

import type { Transport } from '@/Mail/Contracts/Transport';
import type { MailMessage } from '@/Mail/MailMessage';
import { Logger } from '@/Log/Logger';

export class RoundRobinTransport implements Transport {
  /**
   * Index of the transport the *next* message goes to.
   */
  protected cursor = 0;

  constructor(protected transports: Transport[]) {
    if (transports.length === 0) {
      throw new Error('The roundrobin mail transport requires at least one mailer.');
    }
  }

  /**
   * The underlying transports, in rotation order.
   */
  getTransports(): Transport[] {
    return this.transports;
  }

  /**
   * The transport the next send starts with (inspection in tests).
   */
  peek(): Transport {
    return this.transports[this.cursor % this.transports.length];
  }

  async send(message: MailMessage): Promise<void> {
    const errors: unknown[] = [];
    const count = this.transports.length;

    for (let attempt = 0; attempt < count; attempt++) {
      const transport = this.transports[this.cursor % count];

      this.cursor += 1;

      try {
        await transport.send(message);

        return;
      } catch (error) {
        errors.push(error);
      }
    }

    const last = errors[errors.length - 1];

    throw new Error(`All ${count} round-robin mail transports failed. Last error: ${Logger.toMessage(last)}`, {
      cause: last instanceof Error ? last : undefined,
    });
  }
}
