/**
 * Process pipes - Pipe via Process.pipe(...): stdout of each stage flows
 * into the stdin of the next, keyed output identifies stages, failures and
 * timeouts short-circuit the chain, and empty/duplicate configurations are
 * rejected before any process spawns.
 */

import { describe, expect, it } from 'vitest';
import { Process } from '@/Facades/Process';
import { ProcessStartFailedException } from '@/Process/Exceptions/ProcessStartFailedException';
import { ProcessTimedOutException } from '@/Process/Exceptions/ProcessTimedOutException';
import { activeProcessCount, disposeProcessesOnExit, nodeScript, sleep } from './support';

disposeProcessesOnExit();

/** Counts the lines it reads from stdin; only finishes once stdin closes */
const countLines = nodeScript(
  'let data = ""; process.stdin.on("data", (chunk) => (data += chunk)); ' +
    'process.stdin.on("end", () => console.log("lines:" + data.trim().split("\\n").filter(Boolean).length));'
);

const missingBinary = ['orchestr-no-such-binary-xyz'];

describe('pipeline data flow', () => {
  it('feeds the first command stdout into the second and returns the final result', async () => {
    const result = await Process.pipe([
      nodeScript('console.log("red"); console.log("green"); console.log("blue");'),
      countLines,
    ]);

    // The count only lands when stdin was written AND closed correctly.
    expect(result.successful()).toBe(true);
    expect(result.output()).toBe('lines:3\n');
  });

  it('accepts plain string commands: Process.pipe(["...", "..."])', async () => {
    const result = await Process.pipe(['echo hello world', 'wc -w']);

    expect(result.command()).toBe('wc -w');
    expect(result.output().trim()).toBe('2');
  });

  it('threads data through several stages', async () => {
    const result = await Process.pipe([
      nodeScript('console.log("a"); console.log("b"); console.log("c");'),
      countLines,
      nodeScript(
        'let d = ""; process.stdin.on("data", (c) => (d += c)); process.stdin.on("end", () => console.log("seen:" + d.trim()));'
      ),
    ]);

    expect(result.output()).toBe('seen:lines:3\n');
  });

  it('identifies piped processes by key in the output callback', async () => {
    const seen: string[] = [];

    const result = await Process.pipe(
      (pipe) => {
        pipe.as('source').command(nodeScript('console.log("payload");'));
        pipe.as('sink').command(countLines);
      },
      (type, output, key) => seen.push(`${key}:${type}:${output.trim()}`)
    );

    expect(result.output()).toBe('lines:1\n');
    expect(seen).toContain('source:out:payload');
    expect(seen).toContain('sink:out:lines:1');
    // Stage output never bleeds into another stage's key.
    expect(seen.filter((entry) => entry.startsWith('source:'))).toEqual(['source:out:payload']);
  });
});

describe('pipeline failure cleanup', () => {
  it('stops at a failed stage and never spawns the rest (early failure)', async () => {
    const result = await Process.pipe((pipe) => {
      pipe.as('first').command(nodeScript('console.log("partial"); console.error("nope"); process.exit(2);'));
      // If this stage were spawned it would reject with a start failure.
      pipe.as('never').command(missingBinary);
    });

    expect(result.failed()).toBe(true);
    expect(result.exitCode()).toBe(2);
    expect(result.output()).toBe('partial\n');
    expect(result.command()).toContain('process.exit(2)');
    await sleep(50);
    expect(activeProcessCount()).toBe(0);
  });

  it('propagates a timeout from a late stage and leaves nothing running', async () => {
    const error = await Process.pipe((pipe) => {
      pipe.as('source').command(nodeScript('console.log("data");'));
      pipe.as('stall').timeout(0.3).command(nodeScript('setInterval(() => {}, 1000);'));
      pipe.as('unreached').command(countLines);
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ProcessTimedOutException);
    await sleep(50);
    expect(activeProcessCount()).toBe(0);
  });

  it('propagates a start failure from the first stage', async () => {
    const error = await Process.pipe([missingBinary, countLines]).catch((e) => e);

    expect(error).toBeInstanceOf(ProcessStartFailedException);
    expect(error.command).toContain('orchestr-no-such-binary-xyz');

    await sleep(50);
    expect(activeProcessCount()).toBe(0);
  });
});

describe('pipeline validation', () => {
  it('rejects empty pipes before spawning anything', async () => {
    await expect(Process.pipe([])).rejects.toThrow('The process pipe must contain at least one process.');
    await expect(Process.pipe(() => {})).rejects.toThrow('The process pipe must contain at least one process.');

    expect(activeProcessCount()).toBe(0);
  });

  it('rejects duplicate names and command-less stages before spawning', async () => {
    await expect(
      Process.pipe((pipe) => {
        pipe.command(nodeScript('console.log("x");'));
        pipe.as('0').command(nodeScript('console.log("y");'));
      })
    ).rejects.toThrow('The process pipe key "0" is already in use.');

    await expect(
      Process.pipe((pipe) => {
        pipe.as('solo');
      })
    ).rejects.toThrow('A process command is required to invoke the process.');

    expect(activeProcessCount()).toBe(0);
  });
});
