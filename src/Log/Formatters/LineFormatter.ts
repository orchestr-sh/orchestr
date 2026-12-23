/**
 * LineFormatter - the default record presentation
 * Laravel: Monolog\Formatter\LineFormatter (the common single-line output)
 *
 * One line per record:
 *
 *   [2026-11-12T17:00:05.375Z] orchestr.ERROR: user 1 {"id":1}
 *
 * The formatter owns "how": timestamp, level, logger name, the message, the
 * JSON dump of context, and (when present) the extra data. Where the line
 * lands is the handler's business alone (SRP).
 *
 * Value shaping - exception structure, circular-reference safety and
 * secret redaction - is inherited from NormalizerFormatter so the line, JSON
 * and Slack presentations all render context the same way (DRY). A configurable
 * `template` mirrors Monolog's `%datetime% %channel%.%level_name% %message%
 * %context% %extra%` knobs, and `replacePlaceholders` lets a channel
 * re-interpolate `{placeholders}` at format time.
 */

import type { Formatter, LogRecord } from '@/Log/Contracts/Logging';
import { levelName } from '@/Log/Contracts/Logging';
import { NormalizerFormatter, type NormalizerOptions } from '@/Log/Formatters/NormalizerFormatter';
import { interpolate } from '@/Log/Message';

export interface LineFormatterOptions extends NormalizerOptions {
  /** Timestamp format; 'iso' (default) or a space-separated datetime */
  dateFormat?: 'iso' | 'datetime';
  /** Monolog-style template; defaults to the Orchestr single-line shape */
  template?: string;
  /** Re-interpolate {placeholders} from context at format time */
  replacePlaceholders?: boolean;
  /** Drop the context/extra JSON when the bag is empty */
  ignoreEmptyContextAndExtra?: boolean;
  /** Keep newlines inside the message/values instead of collapsing them */
  allowInlineLineBreaks?: boolean;
}

const DEFAULT_TEMPLATE = '[%datetime%] %name%.%level_name%: %message% %context% %extra%';

export class LineFormatter extends NormalizerFormatter implements Formatter {
  protected dateFormat: 'iso' | 'datetime';

  protected template: string;

  protected replacePlaceholders: boolean;

  protected ignoreEmptyContextAndExtra: boolean;

  protected allowInlineLineBreaks: boolean;

  constructor(options: LineFormatterOptions = {}) {
    super(options);

    this.dateFormat = options.dateFormat ?? 'iso';
    this.template = options.template ?? DEFAULT_TEMPLATE;
    this.replacePlaceholders = options.replacePlaceholders ?? false;
    this.ignoreEmptyContextAndExtra = options.ignoreEmptyContextAndExtra ?? false;
    this.allowInlineLineBreaks = options.allowInlineLineBreaks ?? false;
  }

  /**
   * Render one complete log line, newline included.
   *
   * The template is split on spaces and each token substituted independently,
   * then empty tokens (an absent context/extra bag) are dropped and the rest
   * rejoined: this keeps spaces *inside* a message or JSON value intact rather
   * than squeezing them away, which is why a naive `/\s+/g` collapse is wrong.
   */
  format(record: LogRecord): string {
    const context = this.normalize(record.context);
    const extra = this.normalize(record.extra ?? {});

    const message = this.replacePlaceholders ? interpolate(record.message, record.context) : record.message;

    const values: Record<string, string> = {
      '%datetime%': this.renderDate(record),
      '%name%': record.name,
      '%channel%': record.channel,
      '%level_name%': levelName(record.level),
      '%message%': message,
      '%context%': this.stringify(context, false),
      '%extra%': this.stringify(extra, true),
    };

    const line = this.template
      .split(' ')
      .map((token) => this.substitute(token, values))
      .filter((token) => token !== '')
      .join(' ');

    return `${this.collapse(line)}\n`;
  }

  /**
   * Replace every placeholder inside one template token (e.g. the combined
   * `%name%.%level_name%`) with its rendered value.
   */
  private substitute(token: string, values: Record<string, string>): string {
    let result = token;

    for (const [placeholder, value] of Object.entries(values)) {
      if (result.includes(placeholder)) {
        result = result.split(placeholder).join(value);
      }
    }

    return result;
  }

  private renderDate(record: LogRecord): string {
    if (this.dateFormat === 'datetime') {
      return record.time.toISOString().slice(0, 19).replace('T', ' ');
    }

    return record.time.toISOString();
  }

  private stringify(values: Record<string, any>, isExtra: boolean): string {
    if (Object.keys(values).length === 0) {
      // An empty extra bag is always dropped - the classic single-line shape
      // ends at the context. An empty context renders `{}` unless the caller
      // asked to ignore empty bags, matching Monolog's LineFormatter knobs.
      return isExtra || this.ignoreEmptyContextAndExtra ? '' : '{}';
    }

    try {
      return JSON.stringify(values) ?? '{}';
    } catch {
      return '{"unserializable":true}';
    }
  }

  /**
   * One record stays one line unless inline breaks are allowed: newlines a
   * message or value introduces become spaces.
   */
  private collapse(value: string): string {
    return this.allowInlineLineBreaks ? value : value.replace(/\n/g, ' ');
  }
}
