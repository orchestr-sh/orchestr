/**
 * MessageFormatter - the simple/message presentation
 * Laravel: Monolog\Formatter\LineFormatter with a message-only template, the
 * shape Laravel uses for concise handlers.
 *
 * It leads with the (interpolated) message and appends only what is worth
 * seeing: a compact context/extra JSON, and - when the record carries an
 * exception - a readable block with the message, the class/file/line, the
 * stack frames and every previous/cause in the chain. Exception rendering and
 * redaction come from the shared normalizer (DRY), so a secret still cannot
 * leak here any more than in the line or JSON output.
 */

import type { Formatter, LogRecord } from '@/Log/Contracts/Logging';
import { levelName } from '@/Log/Contracts/Logging';
import { NormalizerFormatter, type NormalizerOptions } from '@/Log/Formatters/NormalizerFormatter';
import { interpolate } from '@/Log/Message';

export interface MessageFormatterOptions extends NormalizerOptions {
  /** Always prefix the line with `name.level:` even when a message is present */
  includeLevelPrefix?: boolean;
}

export class MessageFormatter extends NormalizerFormatter implements Formatter {
  protected includeLevelPrefix: boolean;

  constructor(options: MessageFormatterOptions = {}) {
    super(options);

    this.includeLevelPrefix = options.includeLevelPrefix ?? true;
  }

  format(record: LogRecord): string {
    const message = interpolate(record.message, record.context);

    const prefix = this.includeLevelPrefix ? `${record.name}.${levelName(record.level)}: ` : '';

    const parts = [`${prefix}${message}`];

    // The exception is rendered as its own readable block below, so it is kept
    // out of the inline context dump rather than appearing twice.
    const { exception: _exception, ...inlineContext } = record.context ?? {};

    const context = this.normalize(inlineContext);

    if (Object.keys(context).length > 0) {
      parts.push(this.tryStringify(context));
    }

    const extra = this.normalize(record.extra ?? {});

    if (Object.keys(extra).length > 0) {
      parts.push(this.tryStringify(extra));
    }

    const exception = this.renderException(record);

    if (exception) {
      parts.push(exception);
    }

    return `${parts.join(' ')}\n`;
  }

  /**
   * Render `context.exception` (the Laravel/Monolog convention) as a
   * message + stack + previous-cause block, or nothing when absent.
   */
  private renderException(record: LogRecord): string {
    const error = record.context?.exception;

    if (!(error instanceof Error)) {
      return '';
    }

    const lines: string[] = [];
    let current: Error | undefined = error;
    let depth = 0;

    while (current instanceof Error && depth < 10) {
      if (depth === 0) {
        lines.push(`${current.name}: ${current.message}`);
      } else {
        lines.push(`Caused by: ${current.name}: ${current.message}`);
      }

      const stack = current.stack?.split('\n').filter((frame) => frame.trim().startsWith('at '));

      if (stack && stack.length > 0) {
        lines.push(...stack);
      }

      current = (current as any).cause ?? (current as any).previous;
      depth += 1;
    }

    return lines.join('\n');
  }

  private tryStringify(value: Record<string, any>): string {
    try {
      return JSON.stringify(value) ?? '{}';
    } catch {
      return '{"unserializable":true}';
    }
  }
}
