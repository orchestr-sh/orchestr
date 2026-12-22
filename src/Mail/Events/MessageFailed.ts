/**
 * MessageFailed Event
 *
 * Dispatched when a delivery attempt fails: the mailer reports it as the
 * transport rejects the message, and a queued send reports it when the
 * `SendQueuedMailable` job fails before (or apart from) delivery. The
 * error still surfaces to the caller - the event is the notification,
 * not the handling.
 * The Orchestr counterpart of Laravel's failure reporting on the mailer
 * and queued mailable (Illuminate\Notifications\Events\NotificationFailed
 * for the notification side).
 */

import type { MailMessage } from '@/Mail/MailMessage';
import { Event } from '@/Events/Event';

export class MessageFailed extends Event {
  /**
   * Marker flagging an error as having already produced a MessageFailed
   * event, so a second reporter (the queue layer, say) can skip the
   * duplicate without losing the failure.
   */
  private static readonly reported = Symbol('orchestr.mail.failureReported');

  /**
   * Flag an error as reported (no-op for primitives/frozen errors).
   */
  static markReported(error: unknown): void {
    if (typeof error === 'object' && error !== null) {
      try {
        Object.defineProperty(error, MessageFailed.reported, {
          value: true,
          enumerable: false,
          configurable: true,
        });
      } catch {
        // frozen errors cannot carry the marker; the second report stands.
      }
    }
  }

  /**
   * Whether a MessageFailed event has already been dispatched for this error.
   */
  static wasReported(error: unknown): boolean {
    return (
      typeof error === 'object' && error !== null && (error as Record<symbol, unknown>)[MessageFailed.reported] === true
    );
  }

  constructor(
    /** The addresses delivery failed for */
    public readonly failedRecipients: string[],

    /**
     * The rendered message, or null when the send failed before a
     * message existed (e.g. the mailable never rendered).
     */
    public readonly message: MailMessage | null = null,

    /** The mailable behind the message, if the send was mailable-driven */
    public readonly mailable: any = null,

    /** The error the transport (or queue) reported */
    public readonly error: unknown = null
  ) {
    super();
  }
}
