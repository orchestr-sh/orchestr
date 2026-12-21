/**
 * Process timeouts - total and idle budgets, forever, and the
 * ensureNotTimedOut() guard.
 *
 * Every timeout path must terminate the child and reject with the right
 * exception carrying a result, and must not leave a tracked process, timer
 * or listener behind.
 */

import { describe, expect, it } from 'vitest';
import { Process } from '@/Facades/Process';
import { ProcessTimedOutException } from '@/Process/Exceptions/ProcessTimedOutException';
import { activeProcessCount, disposeProcessesOnExit, nodeScript, sleep } from './support';

disposeProcessesOnExit();

describe('total timeout', () => {
  it('terminates the child and throws with a captured result', async () => {
    const source = 'console.log("working"); setInterval(() => {}, 600000);';

    let caught: ProcessTimedOutException | null = null;

    try {
      await Process.timeout(0.5).run(nodeScript(source));
    } catch (error) {
      caught = error as ProcessTimedOutException;
    }

    expect(caught).toBeInstanceOf(ProcessTimedOutException);
    expect(caught!.timeoutType).toBe('general');
    expect(caught!.message).toContain('exceeded the timeout of 0.5 seconds');

    const result = caught!.result;

    expect(result.seeInOutput('working')).toBe(true);
    expect(result.failed()).toBe(true);
    // 143/137: the child was terminated by SIGTERM (SIGKILL as insurance).
    expect(result.exitCode()).toBeGreaterThanOrEqual(128);
    expect([143, 137]).toContain(result.exitCode());

    // Timers and streams are released once the kill completes.
    await sleep(150);
    expect(activeProcessCount()).toBe(0);
  });

  it('applies a 60 second default', () => {
    expect(Process.newPendingProcess().getTimeout()).toBe(60);
  });

  it('rejects negative budgets', () => {
    expect(() => Process.timeout(-1)).toThrow(/positive/);
    expect(() => Process.idleTimeout(-1)).toThrow(/positive/);
  });
});

describe('idle timeout', () => {
  it('fires when the process goes quiet, even while it keeps producing later', async () => {
    const source = 'console.log("start"); setTimeout(() => console.log("late"), 5000);';
    let caught: ProcessTimedOutException | null = null;

    try {
      await Process.timeout(20).idleTimeout(0.5).run(nodeScript(source));
    } catch (error) {
      caught = error as ProcessTimedOutException;
    }

    expect(caught).toBeInstanceOf(ProcessTimedOutException);
    expect(caught!.timeoutType).toBe('idle');
    expect(caught!.message).toContain('exceeded the idle timeout of 0.5 seconds without output');
    expect(caught!.result.seeInOutput('start')).toBe(true);

    await sleep(150);
    expect(activeProcessCount()).toBe(0);
  });

  it('is fed by continuous output and does not fire', async () => {
    const source =
      'let n = 0; const timer = setInterval(() => { console.log("beat" + (++n)); if (n >= 4) clearInterval(timer); }, 60);';
    const result = await Process.timeout(20).idleTimeout(1).run(nodeScript(source));

    expect(result.successful()).toBe(true);
    expect(result.seeInOutput('beat1')).toBe(true);
    expect(result.seeInOutput('beat4')).toBe(true);
  });

  it('cannot be combined with quietly()', async () => {
    await expect(Process.quietly().idleTimeout(1).run(nodeScript('console.log(1);'))).rejects.toThrow(
      'Idle timeout cannot be set while the output is disabled.'
    );
  });
});

describe('forever', () => {
  it('disables the total budget', async () => {
    const pending = Process.forever();

    expect(pending.getTimeout()).toBeNull();

    const result = await pending.run(nodeScript('console.log("slow but done");'));

    expect(result.successful()).toBe(true);
  });
});
