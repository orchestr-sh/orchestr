/**
 * MessageSent Event
 *
 * Dispatched after a message has been delivered successfully - a
 * cancelled (via MessageSending) or failed send never fires it. The
 * message instance is the delivered one, including any mutations a
 * MessageSending listener made.
 * Mirrors Illuminate\Mail\Events\MessageSent.
 */

import type { MailMessage } from '@/Mail/MailMessage';
import { Event } from '@/Events/Event';

export class MessageSent extends Event {
  constructor(
    /** The message that was delivered */
    public readonly message: MailMessage,

    /** The mailable behind the message, if the send was mailable-driven */
    public readonly mailable: any = null,

    /** The transport's response, when it reports one */
    public readonly response: unknown = null
  ) {
    super();
  }
}
