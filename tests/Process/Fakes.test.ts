/**
 * Process fakes - results, sequences, lifecycle descriptions, stray
 * prevention and the recording pools and pipes share.
 *
 * Nothing in this file may spawn a child to answer a faked command, which
 * is checked by faking commands the OS could not execute at all.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Process } from '@/Facades/Process';
import { ProcessFailedException } from '@/Process/Exceptions/ProcessFailedException';
import { ProcessStartFailedException } from '@/Process/Exceptions/ProcessStartFailedException';
import { defaultFactory, Factory } from '@/Process/Factory';
import { FakeInvokedProcess } from '@/Process/FakeInvokedProcess';
import { FakeProcessResult } from '@/Process/FakeProcessResult';
import { activeProcessCount, disposeProcessesOnExit, nodeScript, sleep } from './support';

const impossible = ['orchestr-no-such-binary-xyz'];
const impossiblePattern = 'orchestr-no-such-binary-xyz*';

disposeProcessesOnExit();

// Laravel hands every test a fresh container (and so a fresh factory);
// here the facade's default factory is process-wide, so faking has to be
// undone between tests exactly like the TestCase does on teardown.
beforeEach(() => {
  defaultFactory().stopFaking();
});

afterEach(() => {
  defaultFactory().stopFaking();
});

describe('faked synchronous processes', () => {
  it('answers a wildcard pattern without spawning anything', async () => {
    Process.fake({ 'git *': Process.result('nothing to commit') });

    const result = await Process.run('git commit -m "init"');

    expect(result.output()).toBe('nothing to commit\n');
    expect(result.errorOutput()).toBe('');
    expect(result.exitCode()).toBe(0);
    expect(result.successful()).toBe(true);
    expect(result.command()).toBe('git commit -m "init"');
    expect(activeProcessCount()).toBe(0);
  });

  it('answers array commands matched through their plain argv', async () => {
    Process.fake({ [impossiblePattern]: Process.result('fake only') });

    const result = await Process.run([...impossible, '--version']);

    // A real spawn would have failed with ENOENT instead.
    expect(result.output()).toBe('fake only\n');
    expect(result.command()).toBe(`'${impossible[0]}' '--version'`);
  });

  it('falls back to an empty successful result for fake() without arguments', async () => {
    Process.fake();

    const result = await Process.run([...impossible]);

    expect(result).toBeInstanceOf(FakeProcessResult);
    expect(result.output()).toBe('');
    expect(result.exitCode()).toBe(0);
    expect(result.successful()).toBe(true);
  });

  it('resolves a callback handler against the pending process', async () => {
    Process.fake((pending) => Process.result(`${String(pending.getCommand())}:${pending.getPath() ?? ''}`, '', 2));

    const result = await Process.path('/srv').run('deploy.sh');

    expect(result.output()).toBe('deploy.sh:/srv\n');
    expect(result.exitCode()).toBe(2);
    expect(result.failed()).toBe(true);
  });

  it('normalises string and line-array output like Laravel does', async () => {
    Process.fake({
      'plain *': Process.result('already trailing\n'),
      'lines *': Process.result(['line 1', '', 'line 2']),
      'empty *': Process.result(),
    });

    expect((await Process.run('plain out')).output()).toBe('already trailing\n');
    expect((await Process.run('lines out')).output()).toBe('line 1\n\nline 2\n');
    expect((await Process.run('empty out')).output()).toBe('');
  });

  it('carries error output and a failing exit code into throw()', async () => {
    Process.fake({ 'boom *': Process.result('partial', 'kaboom', 1) });

    const result = await Process.run('boom now');

    expect(result.errorOutput()).toBe('kaboom\n');
    expect(result.seeInErrorOutput('kaboom')).toBe(true);

    expect(() => result.throw()).toThrow(ProcessFailedException);

    try {
      result.throwIf(true, (failed, exception) => {
        expect(failed).toBe(result);
        expect(exception.name).toBe('ProcessFailedException');
      });
    } catch (error) {
      expect((error as ProcessFailedException).result).toBe(result);
    }
  });

  it('accepts shorthand payloads: strings, line arrays and exit codes', async () => {
    Process.fake({
      'text *': 'just text',
      'list *': ['one', 'two'],
      'code *': 78,
    });

    expect((await Process.run('text go')).output()).toBe('just text\n');
    expect((await Process.run('list go')).output()).toBe('one\ntwo\n');
    expect((await Process.run('code go')).exitCode()).toBe(78);
    expect((await Process.run(['code', 'go'])).exitCode()).toBe(78);
  });

  it('throws an error value handed to fake()', async () => {
    Process.fake({ 'cat me': new Error('fake exception message') });

    await expect(Process.run('cat me')).rejects.toThrow('fake exception message');
    await expect(Process.start('cat me')).rejects.toThrow('fake exception message');
  });

  it('picks the most specific applicable fake, whatever the order registered in', async () => {
    Process.fake({
      'git *': 'generic git',
      'git commit *': 'specific commit',
      '*': 'catch-all',
      'git status': 'exact status',
    });

    expect((await Process.run('git commit -m x')).output()).toBe('specific commit\n');
    expect((await Process.run('git status')).output()).toBe('exact status\n');
    expect((await Process.run('git push origin')).output()).toBe('generic git\n');
    expect((await Process.run('npm test')).output()).toBe('catch-all\n');
  });

  it('treats a positional list as the catch-all shorthand', async () => {
    Process.fake(['ls output']);

    expect((await Process.run('ls -la')).output()).toBe('ls output\n');
    expect((await Process.run('anything else')).output()).toBe('ls output\n');
  });

  it('matches multiline commands through embedded wildcards', async () => {
    Process.fake({
      '*--branch main*': 'not this one',
      '*--branch develop*': 'yes thank you',
    });

    const result = await Process.run('git clone --depth 1 --single-branch --branch develop git://some-url .');

    expect(result.output()).toBe('yes thank you\n');
  });
});

describe('fake process sequences', () => {
  it('advances per matching command', async () => {
    Process.fake({
      'ls *': Process.sequence().push('ls command 1').push('ls command 2'),
      'cat *': 'cat command',
    });

    expect((await Process.run('ls -la')).output()).toBe('ls command 1\n');
    expect((await Process.run('ls -la')).output()).toBe('ls command 2\n');
    expect((await Process.run('cat composer.json')).output()).toBe('cat command\n');
  });

  it('keeps sequence state per command pattern', async () => {
    const shared = Process.sequence().push('first').push('second');

    Process.fake({ 'git *': shared, 'npm *': shared });

    expect((await Process.run('git status')).output()).toBe('first\n');
    expect((await Process.run('npm test')).output()).toBe('first\n');
    expect((await Process.run('git status')).output()).toBe('second\n');
    expect((await Process.run('npm test')).output()).toBe('second\n');
  });

  it('fails clearly once exhausted', async () => {
    Process.fake({ 'ls *': Process.sequence().push('only one') });

    expect((await Process.run('ls -la')).output()).toBe('only one\n');

    await expect(Process.run('ls -la')).rejects.toThrow(
      'A process was invoked, but the process result sequence is empty.'
    );
  });

  it('answers a default instead of failing when told not to', async () => {
    Process.fake({ 'ls *': Process.sequence().push('ls command 1').dontFailWhenEmpty() });

    expect((await Process.run('ls -la')).output()).toBe('ls command 1\n');
    expect((await Process.run('ls -la')).output()).toBe('');

    Process.fake({
      'ls *': Process.sequence()
        .push('one')
        .whenEmpty(Process.result('tired', '', 9)),
    });

    expect((await Process.run('ls -la')).output()).toBe('one\n');
    expect((await Process.run('ls -la')).exitCode()).toBe(9);
    expect((await Process.run('ls -la')).output()).toBe('tired\n');
  });

  it('walks a sequence of lifecycle descriptions, also asynchronously', async () => {
    Process.fake({
      'build *': Process.sequence().push(Process.describe().output('debug').exitCode(0)).push('release'),
    });

    const first = await Process.start('build app');
    expect((await first.wait()).output()).toBe('debug\n');

    expect((await Process.run('build app')).output()).toBe('release\n');

    // Both commands were recorded, in sequence order.
    expect(Process.recorded().length).toBe(2);
  });
});

describe('faked asynchronous processes', () => {
  it('honours running iterations and releases staged output incrementally', async () => {
    Process.fake(() => Process.describe().output('ONE').output('TWO').output('THREE').runsFor(3));

    const invoked = await Process.start('echo one; sleep 1; echo two; sleep 1; echo three');

    const latest: string[] = [];
    const full: string[] = [];

    while (invoked.running()) {
      latest.push(invoked.latestOutput());
      full.push(invoked.output());
    }

    expect(latest).toEqual(['ONE\n', 'THREE\n', '']);
    expect(full).toEqual(['ONE\nTWO\n', 'ONE\nTWO\nTHREE\n', 'ONE\nTWO\nTHREE\n']);
    expect(invoked.id()).toBeNull();
  });

  it('delivers staged stdout and stderr to the start callback while waiting', async () => {
    Process.fake(() => Process.describe().output('building').errorOutput('warn').output('done').exitCode(0).runsFor(4));

    const seen: string[] = [];
    const invoked = await Process.start('build.sh', (type, output) => seen.push(`${type}:${output}`));

    expect(invoked).toBeInstanceOf(FakeInvokedProcess);

    const result = await invoked.wait();

    expect(seen).toEqual(['out:building\n', 'err:warn\n', 'out:done\n']);
    expect(result.output()).toBe('building\ndone\n');
    expect(result.errorOutput()).toBe('warn\n');
    expect(result.successful()).toBe(true);
  });

  it('reports incremental output through the handler too', async () => {
    Process.fake(() => Process.describe().output('first').output('second').runsFor(2));

    const invoked = (await Process.start('watch.sh', () => {})) as FakeInvokedProcess;

    // A full read drains the staged lines, exactly like latestOutput() does.
    expect(invoked.latestOutput()).toBe('first\n');
    expect(invoked.output()).toBe('first\nsecond\n');
    expect(invoked.latestOutput()).toBe('');

    await invoked.wait();

    expect(invoked.output()).toBe('first\nsecond\n');
  });

  it('stops waiting as soon as the handler matches, then resumes', async () => {
    Process.fake(() => Process.describe().output('FIRST').output('SECOND').output('THIRD').output('FOURTH').runsFor(4));

    const invoked = await Process.start('tail -f log');

    const firstPass: string[] = [];
    const firstResult = await invoked.waitUntil((type, output) => {
      firstPass.push(output);

      return output.includes('SECOND');
    });

    expect(firstPass).toEqual(['FIRST\n', 'SECOND\n']);
    expect(firstResult.successful()).toBe(true);

    const secondPass: string[] = [];
    await invoked.waitUntil((type, output) => {
      secondPass.push(output);

      return false;
    });

    expect(secondPass).toEqual(['THIRD\n', 'FOURTH\n']);
  });

  it('records signals instead of killing a child', async () => {
    Process.fake(() => Process.describe().runsFor(5));

    const invoked = (await Process.start('sleep 100')) as FakeInvokedProcess;

    invoked.signal('SIGTERM');
    invoked.signal(9);

    expect(invoked.hasReceivedSignal('SIGTERM')).toBe(true);
    expect(invoked.hasReceivedSignal(9)).toBe(true);
    expect(invoked.hasReceivedSignal('SIGHUP')).toBe(false);
    expect(invoked.signals()).toEqual(['SIGTERM', 'SIGKILL']);

    await invoked.wait();
  });

  it('stops and reports the described exit code', async () => {
    Process.fake(() => Process.describe().output('STARTED').exitCode(143).runsFor(10));

    const invoked = (await Process.start('sleep 100')) as FakeInvokedProcess;

    expect(invoked.running()).toBe(true);
    expect(invoked.id()).toBe(1000);
    expect(await invoked.stop()).toBe(143);
    expect(invoked.running()).toBe(false);
    expect(invoked.id()).toBeNull();

    // Stopping drains nothing further into the handler.
    const seen: string[] = [];
    const other = (await Process.start('sleep 100', (type, output) => seen.push(output))) as FakeInvokedProcess;

    while (other.running()) {
      other.stop();
    }

    expect(seen).toEqual(['STARTED\n']);
  });

  it('describes a custom process id and never times out', async () => {
    Process.fake(() => Process.describe().id(4242).runsFor(10));

    const invoked = await Process.timeout(0.05).start('sleep 100');

    expect(invoked.id()).toBe(4242);

    await sleep(80);

    expect(() => invoked.ensureNotTimedOut()).not.toThrow();

    const result = await invoked.wait();

    expect(result.successful()).toBe(true);
  });

  it('suppresses staged output for quiet runs, like a real child', async () => {
    Process.fake(() => Process.describe().output('hidden').runsFor(1));

    const seen: string[] = [];
    const invoked = await Process.quietly().start('secret.sh', (type, output) => seen.push(output));

    const result = await invoked.wait();

    expect(seen).toEqual([]);
    expect(result.output()).toBe('hidden\n');
  });

  it('exposes the predicted result and settles without a child', async () => {
    Process.fake({ 'sleep *': Process.result('woke', 'noisy', 3) });

    const invoked = (await Process.start('sleep 1')) as FakeInvokedProcess;

    expect(invoked.predictProcessResult().exitCode()).toBe(3);
    expect(invoked.predictProcessResult().command()).toBe('sleep 1');

    await invoked.settlement;

    const result = await invoked.wait();

    expect(result.exitCode()).toBe(3);
    expect(result.output()).toBe('woke\n');
    expect(result.errorOutput()).toBe('noisy\n');
    expect(invoked.hasReceivedSignal('SIGTERM')).toBe(false);
    expect(activeProcessCount()).toBe(0);
  });
});

describe('pools and pipes under fakes', () => {
  it('runs a faked pool concurrently and records every command', async () => {
    Process.fake({ 'sleep *': Process.result('slept') });

    const results = await Process.concurrently({ first: 'sleep 1', second: 'sleep 2' });

    expect(results.keys()).toEqual(['first', 'second']);
    expect(results.successful()).toBe(true);
    expect(results.get('first')?.output()).toBe('slept\n');
    expect(results.get('second')?.exitCode()).toBe(0);

    expect(Process.recorded().length).toBe(2);
    Process.assertRanTimes((pending) => String(pending.getCommand()).startsWith('sleep'), 2);
  });

  it('lets a faked pool be inspected and stopped without children', async () => {
    Process.fake(() => Process.describe().runsFor(10));

    const pool = await Process.pool(['sleep 100', 'sleep 100']).start();

    expect(pool.count()).toBe(2);
    expect(pool.running().length).toBe(2);

    await pool.stop();

    expect(pool.running().length).toBe(0);

    const results = await pool.wait();

    expect(results.count()).toBe(2);
    expect(activeProcessCount()).toBe(0);
  });

  it('feeds a piped command the previous faked output', async () => {
    Process.fake({
      'cat *': 'Hello, world\nfoo\nbar',
      'grep *': 'foo\n',
    });

    const final = await Process.pipe(['cat test', 'grep -i "foo"']);

    expect(final.output()).toBe('foo\n');
    expect(Process.recorded().length).toBe(2);
    Process.assertRanInOrder(['cat test', 'grep -i "foo"']);
    Process.assertRan((pending) => pending.getInput() === 'Hello, world\nfoo\nbar\n');
  });

  it('short-circuits a faked pipe at the first failed result', async () => {
    Process.fake({
      'cat *': Process.result('', 'missing', 1),
      'grep *': 'should not run',
    });

    const final = await Process.pipe(['cat test', 'grep -i "foo"']);

    expect(final.exitCode()).toBe(1);
    expect(final.output()).toBe('');
    Process.assertRanTimes('cat test', 1);
    Process.assertDidntRun('grep -i "foo"');
  });
});

describe('preventing stray processes', () => {
  it('throws for an unmatched command before spawning', async () => {
    Process.preventStrayProcesses();
    Process.fake({ 'ls *': 'ls command' });

    expect(Process.preventingStrayProcesses()).toBe(true);

    await expect(Process.run('cat composer.json')).rejects.toThrow(
      'Attempted process [cat composer.json] without a matching fake.'
    );
    await expect(Process.start(['cat', 'composer.json'])).rejects.toThrow(
      'Attempted process [' + `'cat' 'composer.json'` + '] without a matching fake.'
    );

    expect(activeProcessCount()).toBe(0);
  });

  it('runs unmatched commands for real by default', async () => {
    Process.fake({ 'cat *': 'cat command' });

    const result = await Process.run(nodeScript('console.log("really spawned");'));

    expect(result.output()).toBe('really spawned\n');
    expect(Process.preventingStrayProcesses()).toBe(false);
  });

  it('restores real execution and clears prevention on reset', async () => {
    Process.preventStrayProcesses();
    Process.fake({ [impossiblePattern]: 'blocked anyway' });

    expect((await Process.run([...impossible])).output()).toBe('blocked anyway\n');

    Process.stopFaking();

    expect(Process.isFaking()).toBe(false);
    expect(Process.preventingStrayProcesses()).toBe(false);
    expect(Process.isRecording()).toBe(false);

    // Without the fake the same command reaches the OS and fails there.
    await expect(Process.run([...impossible])).rejects.toThrow(ProcessStartFailedException);
  });
});

describe('isolation between factories and tests', () => {
  it('fakes the facade factory only', async () => {
    Process.fake({ [impossiblePattern]: 'fake only' });

    const untouched = new Factory();

    expect(untouched.isFaking()).toBe(false);
    expect(untouched.isRecording()).toBe(false);
    await expect(untouched.run([...impossible])).rejects.toThrow(ProcessStartFailedException);

    expect((await untouched.run(nodeScript('console.log("real");'))).output()).toBe('real\n');
    expect(untouched.recorded()).toEqual([]);

    // And the factory behind the facade still answers from its fakes.
    expect((await Process.run([...impossible])).output()).toBe('fake only\n');
  });

  it('restarts the recording and the fake table per test', async () => {
    // The previous test's fakes are gone: this fake() call installs only
    // the patterns given here, and the log starts empty.
    Process.fake({ 'npm *': 'npm test' });

    expect(Process.recorded()).toEqual([]);
    Process.assertNothingRan();

    expect((await Process.run('npm ci')).output()).toBe('npm test\n');

    // A command no pattern covers still really runs - and stays unrecorded.
    const real = await Process.run(nodeScript('console.log("unrecorded");'));

    expect(real.output()).toBe('unrecorded\n');
    expect(Process.recorded()).toHaveLength(1);

    Process.stopFaking();

    // A second fake() rewinds a reused sequence, so the next test sees the
    // first entry again.
    const reusable = Process.sequence().push('attempt 1').push('attempt 2');

    Process.fake({ 'retry *': reusable });
    expect((await Process.run('retry now')).output()).toBe('attempt 1\n');
    expect((await Process.run('retry now')).output()).toBe('attempt 2\n');

    Process.fake({ 'retry *': reusable });
    expect((await Process.run('retry now')).output()).toBe('attempt 1\n');
  });
});
