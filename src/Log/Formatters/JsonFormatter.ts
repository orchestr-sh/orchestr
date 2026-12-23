/**
 * JsonFormatter - structured log records
 * Laravel: Monolog\Formatter\JsonFormatter
 *
 * Serializes each record as one JSON object on its own line:
 *
 *   {"message":"user 1","context":{"id":1},"level":200,"level_name":"INFO",
 *    "channel":"single","datetime":"...","extra":{}}
 *
 * The exact keys and their order match Monolog, so anything piping these lines
 * into a JSON log aggregator reads them unchanged. Context/extra shaping -
 * exceptions, circular references, redacted secrets - comes from the shared
 * NormalizerFormatter (DRY), and the only JSON-specific concern here is
 * batching mode and newline handling.
 */

import type { Formatter, LogRecord } from '@/Log/Contracts/Logging';
import { levelName, levelNumber } from '@/Log/Contracts/Logging';
import { NormalizerFormatter, type NormalizerOptions } from '@/Log/Formatters/NormalizerFormatter';

export interface JsonFormatterOptions extends NormalizerOptions {
  /**
   * Append a newline after each record so a batch is newline-delimited JSON.
   * Defaults to true (the one-object-per-line stream shape).
   */
  appendNewline?: boolean;
  /**
   * Batch records into a single JSON array instead of one object per line.
   * 'Batch' closes the array on {@link end}; 'None' is the streaming default.
   */
  batchMode?: 'None' | 'Batch';
  /** Nest normalized context/extra instead of flattening - kept for parity */
  maxBatchHandlerCount?: number;
}

export class JsonFormatter extends NormalizerFormatter implements Formatter {
  protected appendNewline: boolean;

  protected batchMode: 'None' | 'Batch';

  private batch: string[] = [];

  constructor(options: JsonFormatterOptions = {}) {
    super(options);

    this.appendNewline = options.appendNewline ?? true;
    this.batchMode = options.batchMode ?? 'None';
  }

  /**
   * The plain object a record becomes, before serialization. Kept public so the
   * Slack/papertrail drivers and tests read the same normalized shape (DRY).
   */
  toArray(record: LogRecord): Record<string, any> {
    return {
      message: record.message,
      context: this.normalize(record.context),
      level: levelNumber(record.level),
      level_name: levelName(record.level),
      channel: record.channel,
      datetime: this.timestamp(record),
      extra: this.normalize(record.extra ?? {}),
    };
  }

  /**
   * Render one record. In streaming mode this is a JSON object plus a newline;
   * in batch mode the object is buffered until {@link end} assembles the array.
   */
  format(record: LogRecord): string {
    const json = this.stringify(this.toArray(record));

    if (this.batchMode === 'Batch') {
      this.batch.push(json);

      return json;
    }

    return this.appendNewline ? `${json}\n` : json;
  }

  /**
   * Assemble and clear a batch of records as a JSON array (no-op when not in
   * batch mode). Handlers flush through this before closing.
   */
  end(): string {
    if (this.batchMode !== 'Batch') {
      return '';
    }

    const batch = this.batch;
    this.batch = [];

    return this.stringify(batch) + (this.appendNewline ? '\n' : '');
  }

  /**
   * JSON with a defensive fallback: a value that survives normalization but not
   * serialization (an exotic getter) still yields a line rather than throwing.
   */
  private stringify(value: any): string {
    try {
      return JSON.stringify(value) ?? 'null';
    } catch {
      return JSON.stringify({ unserializable: true });
    }
  }
}
