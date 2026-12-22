/**
 * Mail events
 *
 * MessageSending fires before delivery (listeners may mutate the message
 * or cancel the send by returning false), MessageSent fires only after a
 * successful delivery, and MessageFailed reports failures distinctly -
 * from the mailer when the transport rejects, and from the queue path
 * when a SendQueuedMailable job fails, exactly once on both routes.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Dispatcher } from '@/Events/Dispatcher';
import { MessageFailed } from '@/Mail/Events/MessageFailed';
import { MessageSending } from '@/Mail/Events/MessageSending';
import { MessageSent } from '@/Mail/Events/MessageSent';
import { Mailable } from '@/Mail/Mailable';
import type { MailTestApp } from './support';
import { createMailApp } from './support';

class WelcomeMail extends Mailable {
  envelope(): void {
    this.subject('Welcome').to('ada@example.com');
  }

  content(): void {
    this.text('hello');
  }
}

class BrokenRenderMail extends Mailable {
  envelope(): void {
    this.subject('Doomed').to('ada@example.com');
  }

  content(): void {
    this.view('does.not.exist');
  }
}

class FailingTransport {
  async send(): Promise<void> {
    throw new Error('relay down');
  }
}

describe('Mail events', () => {
  let test: MailTestApp;
  let events: Dispatcher;

  beforeEach(async () => {
    test = await createMailApp();
    events = new Dispatcher(test.app);
    test.app.instance('events', events);

    test.manager.registerTransport('flaky', () => new FailingTransport() as any);
    test.manager.config.mailers.flaky = { transport: 'flaky' };
    test.manager.setDefaultMailer('flaky');
  });

  afterEach(async () => {
    await test.cleanup();
  });

  describe('MessageSending', () => {
    it('fires before delivery with message and mailable context', async () => {
      const seen: Array<{ subject: string; mailable: unknown; sent: number }> = [];

      events.listen(MessageSending, (event: MessageSending) => {
        seen.push({ subject: event.message.subject, mailable: event.mailable, sent: test.sentThrough().length });
      });

      const mailable = new WelcomeMail();

      test.manager.setDefaultMailer('array');

      await test.manager.send(mailable);

      expect(seen).toHaveLength(1);
      expect(seen[0].subject).toBe('Welcome');
      expect(seen[0].mailable).toBe(mailable);

      // The transport had nothing when the event fired, and everything after.
      expect(seen[0].sent).toBe(0);
      expect(test.sentThrough()).toHaveLength(1);
    });

    it('listeners mutate the message the transport receives', async () => {
      test.manager.setDefaultMailer('array');

      events.listen(MessageSending, (event: MessageSending) => {
        event.message.subject = 'Mutated';
        event.message.addBcc('quiet@example.com');
      });

      await test.manager.send(new WelcomeMail());

      const [message] = test.sentThrough();

      expect(message.subject).toBe('Mutated');
      expect(message.bcc.map((address) => address.address)).toContain('quiet@example.com');
    });

    it('a listener returning false cancels the send without an error', async () => {
      test.manager.setDefaultMailer('array');

      events.listen(MessageSending, () => false);

      const sent: unknown[] = [];

      events.listen(MessageSent, (event) => sent.push(event));

      await expect(test.manager.send(new WelcomeMail())).resolves.toBeUndefined();

      expect(test.sentThrough()).toHaveLength(0);
      expect(sent).toHaveLength(0);
    });

    it('carries no mailable for raw sends', async () => {
      const mailables: unknown[] = [];

      test.manager.setDefaultMailer('array');
      events.listen(MessageSending, (event: MessageSending) => mailables.push(event.mailable));

      await test.manager.raw('Ping', '<p>Pong</p>');

      expect(mailables).toEqual([null]);
      expect(test.sentThrough()).toHaveLength(1);
    });
  });

  describe('MessageSent', () => {
    it('fires after a successful delivery', async () => {
      const order: string[] = [];

      test.manager.setDefaultMailer('array');
      events.listen(MessageSending, () => {
        order.push('sending');
      });
      events.listen(MessageSent, (event: MessageSent) => {
        order.push('sent');
        expect(event.message.subject).toBe('Welcome');
        expect(event.mailable).toBeInstanceOf(WelcomeMail);
      });

      await test.manager.send(new WelcomeMail());

      expect(order).toEqual(['sending', 'sent']);
    });

    it('does not fire when the transport fails', async () => {
      const sent: unknown[] = [];

      events.listen(MessageSent, (event) => sent.push(event));

      await expect(test.manager.send(new WelcomeMail())).rejects.toThrow('relay down');

      expect(sent).toHaveLength(0);
    });
  });

  describe('MessageFailed', () => {
    it('reports transport failures distinctly and rethrows', async () => {
      const failures: MessageFailed[] = [];

      events.listen(MessageFailed, (event: MessageFailed) => failures.push(event));

      const mailable = new WelcomeMail();

      await expect(test.manager.send(mailable)).rejects.toThrow('relay down');

      expect(failures).toHaveLength(1);
      expect(failures[0].failedRecipients).toContain('ada@example.com');
      expect(failures[0].mailable).toBe(mailable);
      expect(failures[0].message).not.toBeNull();
      expect((failures[0].error as Error).message).toBe('relay down');
    });

    it('a queued delivery reports the failure exactly once', async () => {
      const failures: MessageFailed[] = [];

      events.listen(MessageFailed, (event: MessageFailed) => failures.push(event));

      await expect(test.manager.queue(new WelcomeMail())).rejects.toThrow('relay down');

      expect(failures).toHaveLength(1);
      expect(failures[0].message).not.toBeNull();
    });

    it('a job that fails before delivery still reports one failure', async () => {
      const failures: MessageFailed[] = [];

      events.listen(MessageFailed, (event: MessageFailed) => failures.push(event));

      await expect(test.manager.queue(new BrokenRenderMail())).rejects.toThrow();

      expect(failures).toHaveLength(1);
      expect(failures[0].message).toBeNull();
      expect(failures[0].mailable).toBeInstanceOf(BrokenRenderMail);
      expect(failures[0].failedRecipients).toEqual(['ada@example.com']);
    });

    it('calls the mailable failed hook on the queue path', async () => {
      const errors: unknown[] = [];

      class HookedMail extends WelcomeMail {
        failed(error: unknown): void {
          errors.push(error);
        }
      }

      await expect(test.manager.queue(new HookedMail())).rejects.toThrow('relay down');

      expect(errors).toHaveLength(1);
    });
  });
});
