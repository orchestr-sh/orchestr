/**
 * Process pools - Pool / InvokedProcessPool / ProcessPoolResults and the
 * factory's concurrently() entry point.
 *
 * Children are real Node processes, so these suites prove actual overlap
 * (timings), real signal delivery, and that a failed or timed-out command
 * never leaves siblings or their streams running.
 */

import { describe, expect, it } from 'vitest';
import { Process } from '@/Facades/Process';
import { ProcessStartFailedException } from '@/Process/Exceptions/ProcessStartFailedException';
import { ProcessTimedOutException } from '@/Process/Exceptions/ProcessTimedOutException';
import { activeProcessCount, disposeProcessesOnExit, nodeScript, sleep } from './support';

disposeProcessesOnExit();

const forever = nodeScript('setInterval(() => {}, 1000);');
const missingBinary = ['orchestr-no-such-binary-xyz'];

describe('concurrent execution', () => {
  it('runs two pool commands at the same time, not sequentially', async () => {
    const before = Date.now();

    const results = await Process.concurrently([
      nodeScript('setTimeout(() => console.log("a"), 300);'),
      nodeScript('setTimeout(() => console.log("b"), 300);'),
    ]);

    const elapsed = Date.now() - before;

    // Sequential execution would need at least 600ms; the pool overlaps.
    expect(elapsed).toBeLessThan(550);
    expect(results.successful()).toBe(true);
    expect(results.failed()).toBe(false);
    expect(results.get(0)?.output()).toBe('a\n');
    expect(results.get(1)?.output()).toBe('b\n');
  });

  it('keys numeric results by declaration order, not completion order', async () => {
    const results = await Process.concurrently([
      nodeScript('setTimeout(() => console.log("slow"), 120);'),
      nodeScript('console.log("fast");'),
    ]);

    expect(results.keys()).toEqual([0, 1]);
    expect(Object.keys(results.all())).toEqual(['0', '1']);
    expect(results.get(0)?.output()).toBe('slow\n');
    expect(results.get(1)?.output()).toBe('fast\n');
  });

  it('returns results under declared names from a record', async () => {
    const results = await Process.pool({
      first: nodeScript('console.log("one");'),
      second: nodeScript('console.log("two");'),
    }).run();

    expect(results.count()).toBe(2);
    expect(results.successful()).toBe(true);
    expect(results.get('first')?.output()).toBe('one\n');
    expect(results.get('second')?.output()).toBe('two\n');
  });

  it('mixes named and unnamed entries from a configurer callback', async () => {
    const results = await Process.concurrently((pool) => {
      pool.as('greet').command(nodeScript('console.log("hello");'));
      pool.command(nodeScript('console.log("plain");'));
      pool.as('bye').command(nodeScript('console.log("bye");'));
    });

    expect(results.keys()).toEqual(['greet', 0, 'bye']);
    expect(results.get('greet')?.output()).toBe('hello\n');
    expect(results.get(0)?.output()).toBe('plain\n');
    expect(results.all()['bye']?.output()).toBe('bye\n');
    expect([...results].map(([key]) => key)).toEqual(['greet', 0, 'bye']);
  });

  it('inherits fluent process options for each pooled command', async () => {
    const results = await Process.concurrently((pool) => {
      pool
        .as('with-env')
        .env({ ORCHESTR_POOL_FLAG: 'on' })
        .command(nodeScript('console.log(process.env.ORCHESTR_POOL_FLAG);'));
      pool.as('with-timeout').timeout(20).command(nodeScript('console.log("ok");'));
    });

    expect(results.get('with-env')?.output()).toBe('on\n');
    expect(results.get('with-timeout')?.output()).toBe('ok\n');
  });
});

describe('pooled output streaming', () => {
  it('identifies the correct process in the start output callback', async () => {
    const seen: string[] = [];

    const invoked = await Process.pool((pool) => {
      pool.as('alpha').command(nodeScript('console.log("ALPHA");'));
      pool.as('beta').command(nodeScript('console.error("BETA");'));
    }).start((type, output, key) => seen.push(`${key}:${type}:${output.trim()}`));

    const results = await invoked.wait();

    expect(results.successful()).toBe(true);
    expect(seen).toContain('alpha:out:ALPHA');
    expect(seen).toContain('beta:err:BETA');
    expect(seen.filter((entry) => entry.startsWith('alpha:'))).toEqual(['alpha:out:ALPHA']);
  });
});

describe('pool signals and running processes', () => {
  it('exposes running processes and broadcasts signals to all of them', async () => {
    const invoked = await Process.pool([forever, forever]).start();

    await sleep(100);

    expect(invoked.count()).toBe(2);
    expect(invoked.running().length).toBe(2);
    expect(invoked.get(0)?.running()).toBe(true);

    const signaled = invoked.signal('SIGTERM');
    expect(signaled.length).toBe(2);

    const results = await invoked.wait();

    expect(results.successful()).toBe(false);
    expect(results.failed()).toBe(true);
    expect(results.values().map((result) => result.exitCode())).toEqual([143, 143]);
    expect(activeProcessCount()).toBe(0);
  });

  it('accepts numeric POSIX signals across the pool', async () => {
    const invoked = await Process.pool([forever]).start();
    await sleep(50);

    invoked.signal(15); // SIGTERM

    const results = await invoked.wait();
    expect(results.get(0)?.exitCode()).toBe(143);
  });

  it('stop() ends every running child and leaves nothing tracked', async () => {
    const invoked = await Process.pool([forever, forever]).start();
    await sleep(50);

    await invoked.stop();

    expect(invoked.running().length).toBe(0);

    const results = await invoked.wait();
    expect(results.values().every((result) => result.exitCode() === 143)).toBe(true);
    expect(activeProcessCount()).toBe(0);
  });
});

describe('pool failure cleanup', () => {
  it('cleans up siblings when a command fails to start (early failure)', async () => {
    const error = await Process.concurrently([missingBinary, forever]).catch((e) => e);

    expect(error).toBeInstanceOf(ProcessStartFailedException);

    // The healthy long-running child was stopped and settled before the
    // rejection surfaced, so nothing lingers.
    expect(activeProcessCount()).toBe(0);
  });

  it('stops siblings when one command times out (late failure)', async () => {
    const error = await Process.concurrently((pool) => {
      pool.as('quick-fuse').timeout(0.3).command(forever);
      pool.as('patient').command(forever);
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ProcessTimedOutException);
    expect(activeProcessCount()).toBe(0);
  });

  it('reports non-zero exits through the results without throwing', async () => {
    const results = await Process.concurrently([
      nodeScript('console.error("boom"); process.exit(1);'),
      nodeScript('console.log("fine");'),
    ]);

    expect(results.successful()).toBe(false);
    expect(results.failed()).toBe(true);
    expect(results.get(0)?.exitCode()).toBe(1);
    expect(results.get(1)?.exitCode()).toBe(0);
    expect(activeProcessCount()).toBe(0);
  });
});

describe('pool validation', () => {
  it('rejects empty pools before spawning anything', async () => {
    expect(() => Process.pool([])).toThrow('The process pool must contain at least one process.');
    expect(() => Process.pool({})).toThrow('The process pool must contain at least one process.');
    await expect(Process.concurrently(() => {})).rejects.toThrow('The process pool must contain at least one process.');

    expect(activeProcessCount()).toBe(0);
  });

  it('rejects duplicate and invalid names before spawning', async () => {
    await expect(
      Process.concurrently((pool) => {
        pool.as('dup').command(nodeScript('console.log("one");'));
        pool.as('dup').command(nodeScript('console.log("two");'));
      })
    ).rejects.toThrow('The process pool key "dup" is already in use.');

    await expect(
      Process.concurrently((pool) => {
        pool.command(nodeScript('console.log("x");'));
        pool.as('0').command(nodeScript('console.log("y");'));
      })
    ).rejects.toThrow('The process pool key "0" is already in use.');

    await expect(Process.concurrently((pool) => void pool.as('  '))).rejects.toThrow(
      'The process pool key must be a non-empty string.'
    );

    await sleep(50);
    expect(activeProcessCount()).toBe(0);
  });

  it('rejects entries without a command before spawning', async () => {
    await expect(
      Process.concurrently((pool) => {
        pool.as('lazy');
        pool.command('');
      })
    ).rejects.toThrow('A process command is required to invoke the process.');

    expect(activeProcessCount()).toBe(0);
  });

  it('refuses to start the same pool twice', async () => {
    const pool = Process.pool([nodeScript('console.log("once");')]);

    await (await pool.start()).wait();

    await expect(pool.start()).rejects.toThrow('The process pool has already been started.');
  });
});
