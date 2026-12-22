/**
 * Asynchronous processes - start(), incremental output, signals, wait /
 * waitUntil, and ensureNotTimedOut.
 *
 * These exercise Process.start(...) doing other work before wait() and the
 * InvokedProcess surface that only exists for background invocation.
 */

import { describe, expect, it } from 'vitest';
import { Process } from '@/Facades/Process';
import { ProcessTimedOutException } from '@/Process/Exceptions/ProcessTimedOutException';
import { InvokedProcess } from '@/Process/InvokedProcess';
import { activeProcessCount, disposeProcessesOnExit, nodeScript, sleep } from './support';

disposeProcessesOnExit();

describe('start + wait', () => {
  it('lets other work run before wait() and captures the result', async () => {
    const invoked = await Process.timeout(20).start(
      nodeScript('console.log("bg"); setTimeout(() => console.log("done"), 80);')
    );

    // Real work happens while the child runs in the background.
    let otherWork = 0;

    for (let i = 0; i < 1000; i++) {
      otherWork += i;
    }

    expect(invoked.running()).toBe(true);
    expect(typeof invoked.id()).toBe('number');

    const result = await invoked.wait();

    expect(otherWork).toBeGreaterThan(0);
    expect(result.successful()).toBe(true);
    expect(result.seeInOutput('bg')).toBe(true);
    expect(result.seeInOutput('done')).toBe(true);
    expect(invoked.running()).toBe(false);
    expect(invoked.id()).toBeNull();
  });

  it('exposes command() and a process result that references the invoked handle', async () => {
    // Real invocations come back as InvokedProcess; faked ones as
    // FakeInvokedProcess. Both share the handle contract, so the concrete
    // class is asserted explicitly here.
    const invoked = (await Process.start(nodeScript('console.log("x");'))) as InvokedProcess;
    const result = await invoked.wait();

    expect(invoked.command()).toContain('-e');
    expect(result.process()).toBe(invoked);
  });
});

describe('incremental async output', () => {
  it('latestOutput()/latestErrorOutput() drain since the last read', async () => {
    const source =
      'console.log("first"); console.error("bad-one"); ' +
      'setTimeout(() => { console.log("second"); console.error("bad-two"); }, 80); ' +
      'setTimeout(() => process.exit(0), 160);';

    const invoked = await Process.start(nodeScript(source));
    await invoked.wait();

    // First read returns everything captured so far...
    expect(invoked.latestOutput()).toBe('first\nsecond\n');
    expect(invoked.latestErrorOutput()).toBe('bad-one\nbad-two\n');

    // ...and the next read is empty until more arrives.
    expect(invoked.latestOutput()).toBe('');
    expect(invoked.output()).toBe('first\nsecond\n');
  });
});

describe('waitUntil', () => {
  it('stops as soon as the handler returns true and the child can be cleaned up', async () => {
    const source = 'setTimeout(() => console.log("Ready..."), 60); setTimeout(() => {}, 5000);';
    const invoked = await Process.start(nodeScript(source));

    const result = await invoked.waitUntil((type, output) => output.includes('Ready...'));

    // waitUntil returns a live snapshot; the child is still running.
    expect(invoked.running()).toBe(true);
    expect(result.seeInOutput('Ready...')).toBe(true);

    // Terminate it so nothing lingers.
    invoked.signal('SIGTERM');
    await invoked.wait();
    expect(invoked.running()).toBe(false);
  });
});

describe('signals', () => {
  it('SIGTERM ends the process and yields a 128+signal exit code', async () => {
    const invoked = await Process.start(nodeScript('setInterval(() => {}, 1000);'));
    await sleep(50);

    invoked.signal('SIGTERM');
    const result = await invoked.wait();

    expect(result.exitCode()).toBe(143); // 128 + SIGTERM(15)
    expect(result.successful()).toBe(false);
  });

  it('accepts numeric POSIX signals', async () => {
    const invoked = await Process.start(nodeScript('setInterval(() => {}, 1000);'));
    await sleep(50);

    invoked.signal(15); // SIGTERM
    const result = await invoked.wait();

    expect(result.exitCode()).toBe(143);
  });

  it('refuses to signal a process that is no longer running', async () => {
    const invoked = await Process.start(nodeScript('console.log("short");'));
    await invoked.wait();

    expect(() => invoked.signal('SIGTERM')).toThrow('Cannot send signal on a non running process.');
  });
});

describe('resource cleanup', () => {
  it('releases listeners, timers and stdin once the process closes', async () => {
    const invoked = await Process.timeout(20).idleTimeout(5).start(nodeScript('console.log("all done");'));
    await invoked.wait();

    // Only a real child has streams, and only its internals hold the timers.
    const handle = invoked as InvokedProcess;
    const internals = handle as any;

    // No child listeners remain...
    expect(handle.child.listenerCount('spawn')).toBe(0);
    expect(handle.child.listenerCount('error')).toBe(0);
    expect(handle.child.listenerCount('exit')).toBe(0);
    expect(handle.child.listenerCount('close')).toBe(0);
    expect(handle.child.stdout?.listenerCount('data') ?? 0).toBe(0);
    expect(handle.child.stderr?.listenerCount('data') ?? 0).toBe(0);

    // ...no timers remain...
    expect(internals.totalTimer).toBeNull();
    expect(internals.idleTimer).toBeNull();
    expect(internals.killTimer).toBeNull();

    // ...stdin is gone, and the factory no longer tracks the process.
    expect(handle.child.stdin?.destroyed).toBe(true);
    expect(activeProcessCount()).toBe(0);
  });
});

describe('ensureNotTimedOut', () => {
  it('throws for a background process that has already timed out', async () => {
    const invoked = await Process.timeout(0.5).start(nodeScript('setInterval(() => {}, 600000);'));

    // Give the watchdog a chance to fire while the caller polls.
    await sleep(700);

    expect(() => invoked.ensureNotTimedOut()).toThrow(ProcessTimedOutException);

    // The watchdog already terminated the child; draining is safe.
    await invoked.wait().catch(() => {});
  });

  it('does not throw while the budget remains', async () => {
    const invoked = await Process.timeout(20).start(nodeScript('setTimeout(() => {}, 200);'));

    expect(() => invoked.ensureNotTimedOut()).not.toThrow();

    await invoked.wait();
  });
});

describe('quiet async output', () => {
  it('suppresses capture but still invokes the start callback', async () => {
    const seen: string[] = [];
    const invoked = await Process.quietly().start(nodeScript('console.log("silent");'), (type, output) =>
      seen.push(`${type}:${output.trim()}`)
    );

    const result = await invoked.wait();

    expect(result.output()).toBe('');
    expect(seen).toEqual(['out:silent']);
  });

  it('guards reads while output is disabled', async () => {
    const invoked = await Process.quietly().start(nodeScript('console.log("nope");'));
    await invoked.wait();

    expect(() => invoked.output()).toThrow('Output has been disabled.');
    expect(() => invoked.latestOutput()).toThrow('Output has been disabled.');
  });
});
