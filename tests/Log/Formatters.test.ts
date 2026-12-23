/**
 * Logging formatters
 *
 * Covers the three presentations the ticket calls for - line, JSON and the
 * simple/message formatter - including context + extra rendering, exception
 * structure (message, stack, previous causes), PSR-3 {placeholder}
 * interpolation, and that secret/hidden values never reach the output.
 */

import { describe, it, expect } from 'vitest';
import type { LogRecord } from '@/Log/Contracts/Logging';
import { JsonFormatter } from '@/Log/Formatters/JsonFormatter';
import { LineFormatter } from '@/Log/Formatters/LineFormatter';
import { MessageFormatter } from '@/Log/Formatters/MessageFormatter';
import { SlackFormatter } from '@/Log/Formatters/SlackFormatter';

function record(overrides: Partial<LogRecord> = {}): LogRecord {
  return {
    time: new Date('2026-11-12T17:00:05.375Z'),
    level: 'info',
    message: 'user {id} signed in',
    context: { id: 1 },
    name: 'app',
    channel: 'single',
    ...overrides,
  };
}

describe('LineFormatter', () => {
  it('renders the single-line shape with context and keeps one line per record', () => {
    const line = new LineFormatter().format(record({ message: 'user 1 signed in' }));

    expect(line.endsWith('\n')).toBe(true);
    expect(line).toContain('[2026-11-12T17:00:05.375Z]');
    expect(line).toContain('app.INFO: user 1 signed in');
    expect(line).toContain('{"id":1}');
    expect(line.trimEnd().split('\n').length).toBe(1);
  });

  it('omits an empty extra bag and includes it when present', () => {
    const formatter = new LineFormatter();

    expect(formatter.format(record({ message: 'no extra' })).trimEnd()).not.toMatch(/\{\}\s*$/);

    const withExtra = formatter.format(record({ message: 'with extra', extra: { queue: 'high' } }));
    expect(withExtra).toContain('{"queue":"high"}');
  });

  it('re-interpolates {placeholders} when replacePlaceholders is on', () => {
    const formatter = new LineFormatter({ replacePlaceholders: true });

    expect(formatter.format(record())).toContain('user 1 signed in');
  });

  it('supports a Monolog-style template and the compact datetime form', () => {
    const line = new LineFormatter({ template: '%name%.%level_name%: %message%', dateFormat: 'datetime' }).format(
      record({ message: 'hello', context: {} })
    );

    expect(line).toBe('app.INFO: hello\n');
  });

  it('expands an Error in context into message + stack + previous cause', () => {
    const inner = new Error('disk full');
    const outer = new Error('job failed', { cause: inner });

    const line = new LineFormatter().format(
      record({ level: 'error', message: 'failed', context: { exception: outer } })
    );

    expect(line).toContain('"message":"job failed"');
    expect(line).toContain('"message":"disk full"');
    expect(line).toContain('"previous"');
    expect(line).toContain('"trace"');
  });

  it('redacts configured secret keys, deeply, and never emits their values', () => {
    const line = new LineFormatter({ redact: ['password'] }).format(
      record({ context: { password: 'hunter2', user: { password: 'hunter2', name: 'sam' } } })
    );

    expect(line).not.toContain('hunter2');
    expect(line).toContain('"[recacted]"');
    expect(line).toContain('"name":"sam"');
  });
});

describe('JsonFormatter', () => {
  it('emits one documented JSON object per line', () => {
    const line = new JsonFormatter().format(record({ message: 'user 1 signed in' }));
    const parsed = JSON.parse(line);

    expect(Object.keys(parsed)).toEqual(['message', 'context', 'level', 'level_name', 'channel', 'datetime', 'extra']);
    expect(parsed.message).toBe('user 1 signed in');
    expect(parsed.context).toEqual({ id: 1 });
    expect(parsed.level).toBe(200);
    expect(parsed.level_name).toBe('INFO');
    expect(parsed.channel).toBe('single');
    expect(parsed.datetime).toBe('2026-11-12T17:00:05.375Z');
    expect(parsed.extra).toEqual({});
  });

  it('carries structured exceptions and extra data, and redacts secrets', () => {
    const formatter = new JsonFormatter({ redact: ['api_key'] });

    const parsed = JSON.parse(
      formatter.format(
        record({
          context: { api_key: 'sk-live', exception: new Error('boom') },
          extra: { job: 'SendEmail' },
        })
      )
    );

    expect(parsed.extra).toEqual({ job: 'SendEmail' });
    expect(parsed.context.api_key).toBe('[recacted]');
    expect(parsed.context.exception.message).toBe('boom');
    expect(parsed.context.exception.class).toBeDefined();
    expect(JSON.stringify(parsed)).not.toContain('sk-live');
  });

  it('breaks circular references instead of throwing', () => {
    const value: Record<string, any> = { name: 'a' };
    value.self = value;

    const parsed = JSON.parse(new JsonFormatter().format(record({ context: { node: value } })));

    expect(parsed.context.node.self).toBe('[Circular]');
  });
});

describe('MessageFormatter', () => {
  it('leads with the interpolated message and a level prefix', () => {
    const line = new MessageFormatter().format(record());

    expect(line.startsWith('app.INFO: user 1 signed in')).toBe(true);
    expect(line).toContain('{"id":1}');
  });

  it('renders a full exception block with message, stack and previous causes', () => {
    const inner = new Error('root');
    const outer = new Error('outer');
    (outer as any).cause = inner;

    const line = new MessageFormatter().format(record({ message: 'crash', context: { exception: outer } }));

    expect(line).toContain('Error: outer');
    expect(line).toContain('Caused by: Error: root');
  });

  it('can drop the level prefix', () => {
    const line = new MessageFormatter({ includeLevelPrefix: false }).format(record({ message: 'plain', context: {} }));

    expect(line).toBe('plain\n');
  });
});

describe('SlackFormatter', () => {
  it('builds a Block Kit payload with channel header and context block', () => {
    const payload = new SlackFormatter({ channel: '#alerts' }).payload(
      record({ level: 'error', message: 'charge failed', context: { id: 9 } })
    );

    expect(payload.channel).toBe('#alerts');
    expect(payload.text).toContain('single.ERROR: charge failed');
    expect(JSON.stringify(payload.blocks)).toContain('*context*');

    // The context section embeds JSON as mrkdwn text; the escaped payload still
    // carries the id. Read the block's text rather than the doubled escaping.
    const contextBlock = payload.blocks.find((block: any) => block.text.text.startsWith('*context*'));
    expect(contextBlock.text.text).toContain('{"id":9}');
  });

  it('excludes configured fields and redacts secrets', () => {
    const payload = new SlackFormatter({ excludeFields: ['internal'], redact: ['token'] }).payload(
      record({ context: { internal: 'x', token: 'secret', ok: 1 } })
    );

    const text = JSON.stringify(payload);

    expect(text).not.toContain('internal');
    expect(text).not.toContain('secret');
    expect(text).toContain('[recacted]');
  });
});
