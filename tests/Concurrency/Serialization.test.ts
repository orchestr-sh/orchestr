/**
 * Deterministic task serialization
 *
 * The wire format, the captured-closure preflight (free-variable scanner), and
 * the stdout envelope parsing. These are unit-level guarantees behind the
 * process/worker drivers' clean rejections.
 */

import { describe, expect, it } from 'vitest';
import { ENVELOPE_MARKER } from '@/Concurrency/EntryPoints';
import { TaskSerializationException } from '@/Concurrency/Exceptions/TaskSerializationException';
import { findFreeVariables } from '@/Concurrency/FreeVariables';
import { parseEnvelope, decodeValue } from '@/Concurrency/StructuredValue';
import { TASK_GLOBALS, serializeFunctionTask, serializeTask } from '@/Concurrency/Tasks';

describe('free-variable scanner', () => {
  const cases: Array<[string, string[]]> = [
    ['() => 42', []],
    ['function add(a, b) { return a + b; }', []],
    ['(async () => { const r = await fetch("/x"); return r.json(); })', []],
    ['() => { const o = { run() { return Math.max(1, 2); }, val: 3 }; return o.run() + o.val; }', []],
    ['() => { try { return JSON.parse(s); } catch (e) { return e.message; } }', ['s']],
    ['() => { const [a, b] = pair; return a + b; }', ['pair']],
    ['() => { const { x, y: z } = point; return x + z; }', ['point']],
    ['() => `plain static text only`', []],
    ['() => `hello ${name}!`', ['name']],
    ['() => { let i = 0, j = 1; for (const k of items) { i += k; } return [i, j]; }', ['items']],
    ['() => class Widget extends Base {}', ['Base']],
    ['() => { const re = /\\d+/g; return re.test(input); }', ['input']],
    ['() => obj.a?.b', ['obj']],
    ['x => x + 1', []],
    ['() => { for (let i = 0; i < n; i++) {} }', ['n']],
    ['() => { const a = 1_000_000n; return a; }', []],
    ['() => (cond ? left : right)', ['cond', 'right']],
    ['() => { /* comments never count */ return 1 / 2; }', []],
  ];

  it.each(cases)('classifies %s', (source, expected) => {
    expect(findFreeVariables(source, TASK_GLOBALS).sort()).toEqual([...expected].sort());
  });

  it('flags module-scope data reads, the PHP-serialization divergence', () => {
    const threshold = 10;
    const captured = () => threshold * 2;

    expect(() => serializeFunctionTask(captured, 'check')).toThrowError(TaskSerializationException);

    try {
      serializeFunctionTask(captured, 'check');
    } catch (error) {
      const serialization = error as TaskSerializationException;
      expect(serialization.problem).toBe('captured-scope');
      expect(serialization.capturedVariables).toEqual(['threshold']);
      expect(serialization.taskKey).toBe('check');
      // Guidance to the supported alternatives
      expect(serialization.message).toContain('module');
      expect(serialization.message).toContain('sync');
    }
  });
});

describe('serializeTask wire format', () => {
  const base = '/app';

  it('produces the deterministic function payload', () => {
    const payload = serializeTask(() => 1, base, 0);

    expect(payload).toEqual({ v: 1, kind: 'function', source: '() => 1' });
  });

  it('resolves module paths against the base path and defaults the export', () => {
    const payload = serializeTask({ module: 'app/Http/Tasks/report.mjs' }, base, 'report');

    expect(payload.kind).toBe('module');
    expect(payload).toMatchObject({
      v: 1,
      module: '/app/app/Http/Tasks/report.mjs',
      export: 'default',
      arguments: [],
    });
  });

  it('rejects malformed descriptors and non-task values', () => {
    expect(() => serializeTask('just a string' as any, base, 0)).toThrowError(TaskSerializationException);
    expect(() => serializeTask({ module: 'x.mjs', export: 5 } as any, base)).toThrow(/export/);
    expect(() => serializeTask({ module: 'x.mjs', arguments: 'nope' } as any, base)).toThrow(/arguments/);
  });

  it('rejects native code', () => {
    expect(() => serializeFunctionTask(Math.max, 0)).toThrow(/native\/bound code/);
  });
});

describe('stdout envelope parsing', () => {
  const frame = (envelope: unknown) =>
    `${ENVELOPE_MARKER}${Buffer.from(JSON.stringify(envelope)).toString('base64')}\n`;

  it('finds the envelope amid task noise, scanning from the end', () => {
    const output =
      `some log line\n${frame({ ok: true, value: 'first' })}more noise after\n` +
      `decoy ${ENVELOPE_MARKER}not-base64\n${frame({ ok: true, value: 'real' })}`;

    const envelope = parseEnvelope(output);

    expect(envelope.ok).toBe(true);
    expect(decodeValue(envelope.value)).toBe('real');
  });

  it('throws when no valid envelope is present', () => {
    expect(() => parseEnvelope('no markers here')).toThrowError(TaskSerializationException);
  });
});
