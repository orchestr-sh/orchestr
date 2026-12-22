/**
 * Process fake assertions - assertRan, assertRanTimes, assertDidntRun and
 * assertRanInOrder against command strings, argument arrays and predicates,
 * plus what the recorded pairs expose.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessResult as ProcessResultContract } from '@/Process/Contracts/ProcessResult';
import type { PendingProcess } from '@/Process/PendingProcess';
import { Process } from '@/Facades/Process';
import { defaultFactory } from '@/Process/Factory';
import { nodeScript } from './support';

beforeEach(() => {
  defaultFactory().stopFaking();
});

afterEach(() => {
  defaultFactory().stopFaking();
});

describe('assertRan', () => {
  it('accepts a command string', async () => {
    Process.fake({ 'ls *': 'listed' });

    await Process.run('ls -la');

    Process.assertRan('ls -la');

    expect(() => Process.assertRan('cat composer.json')).toThrow('An expected process was not invoked.');
  });

  it('accepts an argument array', async () => {
    Process.fake({ 'php *': 'artisan happy' });

    await Process.run(['php', 'artisan', 'migrate']);

    Process.assertRan(['php', 'artisan', 'migrate']);
    Process.assertDidntRun(['php', 'artisan', 'migrate:rollback']);

    expect(() => Process.assertRan(['php', 'artisan'])).toThrow('An expected process was not invoked.');
  });

  it('accepts a predicate handed the pending process and its result', async () => {
    Process.fake({ 'composer *': Process.result('installed', 'deprecation notice', 0) });

    await Process.timeout(30).path('/srv/app').run('composer install');

    Process.assertRan((pending: PendingProcess, result: ProcessResultContract) => {
      return (
        pending.getCommand() === 'composer install' &&
        pending.getPath() === '/srv/app' &&
        result.seeInErrorOutput('deprecation')
      );
    });

    expect(() => Process.assertRan((pending: PendingProcess) => pending.getTimeout() === 5)).toThrow(
      'An expected process was not invoked.'
    );
  });

  it('does not record processes that ran for real', async () => {
    Process.fake({ 'cat *': 'cat command' });

    await Process.run(nodeScript('console.log("unrecorded");'));

    Process.assertNothingRan();
  });
});

describe('assertRanTimes', () => {
  it('counts matching invocations for strings, arrays and predicates', async () => {
    Process.fake({
      'git *': Process.result('ok'),
      'npm *': Process.result('ok'),
    });

    await Process.run('git fetch');
    await Process.run('git fetch');
    await Process.run(['npm', 'test']);

    Process.assertRanTimes('git fetch', 2);
    Process.assertRanTimes(['npm', 'test'], 1);
    Process.assertRanTimes((pending) => String(pending.getCommand()).startsWith('git'), 2);

    expect(() => Process.assertRanTimes('git fetch', 3)).toThrow('An expected process ran 2 times instead of 3 times.');
  });
});

describe('assertDidntRun', () => {
  it('passes while nothing matches and fails when something does', async () => {
    Process.fake();

    await Process.run('ls -la');
    await Process.run(['git', 'commit']);

    Process.assertDidntRun('cat foo');
    Process.assertDidntRun(['git', 'push']);
    Process.assertNotRan((pending) => pending.getCommand() === 'npm test');

    expect(() => Process.assertDidntRun('ls -la')).toThrow('An unexpected process was invoked.');
    expect(() => Process.assertDidntRun(['git', 'commit'])).toThrow('An unexpected process was invoked.');
  });
});

describe('assertRanInOrder', () => {
  it('checks the exact sequence and count', async () => {
    Process.fake();

    await Process.run('git fetch');
    await Process.run('git reset --hard origin/main');
    await Process.run(['composer', 'install']);

    Process.assertRanInOrder([
      'git fetch',
      'git reset --hard origin/main',
      (pending) => String(pending.getCommand()).startsWith('composer'),
    ]);

    expect(() => Process.assertRanInOrder(['git reset --hard origin/main', 'git fetch'])).toThrow(
      'An expected process was not invoked. Recorded [3] processes instead of [2].'
    );

    expect(() => Process.assertRanInOrder(['git fetch', 'composer install', 'git reset --hard origin/main'])).toThrow(
      'An expected process (#2) was not invoked.'
    );
  });

  it('reports the recorded commands when an expected process is missing', async () => {
    Process.fake();

    await Process.run('php -v');

    expect(() => Process.assertRan('nothing here')).toThrow('Recorded: php -v');
  });
});

describe('the recorded pairs', () => {
  it('pairs each pending process with the result it reported', async () => {
    Process.fake({ 'make *': Process.result('built', 'warning: -j flag', 0) });

    const pending = await Process.command('make all');
    await pending.run();

    const recorded = Process.recorded();

    expect(recorded).toHaveLength(1);

    const [recordedPending, recordedResult] = recorded[0];

    expect(recordedPending).toBe(pending);
    expect(recordedPending.getCommand()).toBe('make all');
    expect(recordedResult.output()).toBe('built\n');
    expect(recordedResult.errorOutput()).toBe('warning: -j flag\n');

    Process.flushRecorded();

    expect(Process.recorded()).toEqual([]);
  });
});
