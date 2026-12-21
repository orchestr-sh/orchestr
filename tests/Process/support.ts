/**
 * Shared helpers for the Process integration tests.
 *
 * Children are real Node processes evaluating tiny inline scripts, so the
 * suites below pin actual spawn behaviour (streams, exit codes, signals,
 * timeouts) rather than a mocked child_process.
 */

import { afterAll } from 'vitest';
import { defaultFactory } from '@/Process/Factory';

/** Command array that runs the snippet in a fresh Node child */
export function nodeScript(source: string, ...args: string[]): string[] {
  return [process.execPath, '-e', source, ...args];
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Factory bookkeeping: processes invoked but not yet settled */
export function activeProcessCount(): number {
  return (defaultFactory() as any).running.size;
}

/** Belt-and-braces cleanup so a suite can never orphan a child */
export function disposeProcessesOnExit(): void {
  afterAll(() => {
    defaultFactory().dispose();
  });
}
