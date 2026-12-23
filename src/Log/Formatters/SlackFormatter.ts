/**
 * SlackFormatter - turns a record into a Slack webhook payload
 * Laravel: Monolog\Formatter\SlackFormatter (Block Kit shape)
 *
 * Formatting belongs in a formatter (SRP): the Slack *handler* only knows how
 * to POST a payload, this class knows what a log record looks like once Slack.
 * The payload is an array of Block Kit sections - a header line with the
 * channel/level/message, then JSON sections for the context and extra data -
 * with the exception formatting and hidden-value redaction reused from the
 * shared normalizer so every formatter renders those the same way (DRY).
 *
 * `format()` returns the payload as JSON text to satisfy the Formatter contract;
 * handlers post {@link payload} directly.
 */

import type { Formatter, LogRecord } from '@/Log/Contracts/Logging';
import { levelName } from '@/Log/Contracts/Logging';
import { NormalizerFormatter } from '@/Log/Formatters/NormalizerFormatter';

export interface SlackFormatterOptions {
  /** Slack channel override (`#general`), sent as `channel` in the payload */
  channel?: string;
  username?: string;
  iconEmoji?: string;
  /** Fields excluded from the rendered context/extra (Slack's exclude_fields) */
  excludeFields?: string[];
  /** Keys whose values must never reach the payload (integrates ticket 049) */
  redact?: string[];
}

interface SlackSection {
  type: 'section';
  text: { type: 'mrkdwn'; text: string };
}

export class SlackFormatter extends NormalizerFormatter implements Formatter {
  protected options: SlackFormatterOptions;

  constructor(options: SlackFormatterOptions = {}) {
    super({ redact: options.redact });

    this.options = options;
  }

  /**
   * The webhook payload object the Slack handler posts.
   */
  payload(record: LogRecord): Record<string, any> {
    const blocks: SlackSection[] = [];

    blocks.push(this.section(`*${record.channel}.${levelName(record.level)}* - ${record.message}`));

    const context = this.omit(this.normalize(record.context));
    const extra = this.omit(this.normalize(record.extra ?? {}));

    if (Object.keys(context).length > 0) {
      blocks.push(this.section(`*context*\n\`${JSON.stringify(context)}\``));
    }

    if (Object.keys(extra).length > 0) {
      blocks.push(this.section(`*extra*\n\`${JSON.stringify(extra)}\``));
    }

    const payload: Record<string, any> = {
      text: `${record.channel}.${levelName(record.level)}: ${record.message}`,
      blocks,
    };

    if (this.options.channel) {
      payload.channel = this.options.channel;
    }

    if (this.options.username) {
      payload.username = this.options.username;
    }

    if (this.options.iconEmoji) {
      payload.icon_emoji = this.options.iconEmoji;
    }

    return payload;
  }

  format(record: LogRecord): string {
    return `${JSON.stringify(this.payload(record))}\n`;
  }

  private section(text: string): SlackSection {
    return { type: 'section', text: { type: 'mrkdwn', text } };
  }

  /**
   * Drop the fields the payload should not carry (Slack's exclude_fields).
   */
  private omit(values: Record<string, any>): Record<string, any> {
    const excluded = this.options.excludeFields;

    if (!excluded || excluded.length === 0) {
      return values;
    }

    const skip = new Set(excluded);

    return Object.fromEntries(Object.entries(values).filter(([key]) => !skip.has(key)));
  }
}
