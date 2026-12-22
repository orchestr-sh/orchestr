/**
 * MessageSending Event
 *
 * Dispatched right before a message is handed to the transport - the
 * listener has the fully rendered message in hand and gets the last say:
 * it may mutate the message (recipients, subject, bodies, headers) or
 * cancel the send entirely by returning `false` (Laravel's
 * `events->until(MessageSending) === false` check).
 * Mirrors Illuminate\Mail\Events\MessageSending.
 */

import type { MailMessage } from '@/Mail/MailMessage';
import { Event } from '@/Events/Event';

export class MessageSending extends Event {
  constructor(
    /** The rendered message about to be delivered */
    public readonly message: MailMessage,

    /** The mailable behind the message, if the send was mailable-driven */
    public readonly mailable: any = null
  ) {
    super();
  }
}
