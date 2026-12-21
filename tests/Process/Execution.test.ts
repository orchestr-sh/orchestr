/**
 * Process execution - array vs string commands, fluent options and the
 * result API (run / start happy + failure paths).
 *
 * Children are tiny `node -e` scripts, so acceptance criteria like
 * "captures stdout/stderr and exit status without invoking a shell" are
 * checked against real spawn behaviour.
 */

import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Process } from '@/Facades/Process';
import { ProcessFailedException } from '@/Process/Exceptions/ProcessFailedException';
import { ProcessStartFailedException } from '@/Process/Exceptions/ProcessStartFailedException';
import { activeProcessCount, disposeProcessesOnExit, nodeScript, sleep } from './support';

disposeProcessesOnExit();

describe('array commands execute without a shell', () => {
  it('captures stdout, stderr, and the exit status', async () => {
    const source = 'console.log("standard out"); console.error("standard error"); process.exit(4);';
    const result = await Process.run(nodeScript(source));

    expect(result.command()).toBe(`'${process.execPath}' '-e' '${source}'`);
    expect(result.exitCode()).toBe(4);
    expect(result.successful()).toBe(false);
    expect(result.failed()).toBe(true);
    expect(result.output()).toBe('standard out\n');
    expect(result.errorOutput()).toBe('standard error\n');
    expect(result.seeInOutput('standard out')).toBe(true);
    expect(result.seeInOutput('nope')).toBe(false);
    expect(result.seeInErrorOutput('standard error')).toBe(true);
    expect(result.seeInErrorOutput('nope')).toBe(false);
  });

  it('passes arguments verbatim - shell metacharacters are not interpreted', async () => {
    const marker = 'literal $HOME `whoami` (parens) && echo pwned >';
    const result = await Process.run(nodeScript('console.log(process.argv.slice(1).join("|"));', marker));

    expect(result.successful()).toBe(true);
    expect(result.output()).toBe(`${marker}\n`);
  });

  it('never interpolates user input into a shell string', async () => {
    // A value crafted to escape a naive `cmd ${value}` template into an
    // injected command must instead arrive as a single literal argument.
    const payload = `x'; process.exit = 1; require("fs").writeFileSync(process.env.INJECT_FILE, "pwned"); //`;
    const injected = join(tmpdir(), `orchestr-injected-${Date.now()}`);

    const result = await Process.env({ INJECT_FILE: injected }).run(
      nodeScript('console.log(process.argv.slice(1).length + ":" + process.argv[1].length);', payload)
    );

    expect(result.successful()).toBe(true);
    expect(result.output().trim()).toBe(`1:${payload.length}`);
    expect(() => readFileSync(injected, 'utf8')).toThrow();
  });

  it('rejects with a start failure when an array executable is missing', async () => {
    const error = await Process.run(['orchestr-no-such-binary-xyz', '--version']).catch((e) => e);

    expect(error).toBeInstanceOf(ProcessStartFailedException);
    expect(error.command).toContain('orchestr-no-such-binary-xyz');
    expect(error.cause.code).toBe('ENOENT');

    // The failed spawn must not leave a tracked child behind.
    await sleep(50);
    expect(activeProcessCount()).toBe(0);
  });
});

describe('string commands use the shell explicitly', () => {
  it('runs the string through the platform shell (chaining works)', async () => {
    const out = join(tmpdir(), `orchestr-chain-${process.pid}-${Date.now()}.txt`);
    const result = await Process.run(`echo chained > ${out}`);

    expect(result.command()).toBe(`echo chained > ${out}`);
    expect(result.exitCode()).toBe(0);
    expect(readFileSync(out, 'utf8').trim()).toBe('chained');

    rmSync(out, { force: true });
  });

  it('a string that is not a bare program resolves through the shell (127 on miss)', async () => {
    // No shell would mean an ENOENT start failure; the shell instead
    // reports a non-zero status, proving the string path is shell-backed.
    const result = await Process.run('orchestr-no-such-binary-xyz --version');

    expect(result.failed()).toBe(true);
    expect(result.exitCode()).not.toBe(0);
  });
});

describe('result guards', () => {
  it('throw()/throwIf() pass successful results through untouched', async () => {
    const result = await Process.run(nodeScript('console.log("ok");'));

    expect(result.throw()).toBe(result);
    expect(result.throwIf(false)).toBe(result);
    expect(result.throwIf(true)).toBe(result); // success never throws
  });

  it('throw() raises a result-aware exception for non-zero exits', async () => {
    const source = 'console.log("to stdout"); console.error("to stderr"); process.exit(3);';
    const result = await Process.run(nodeScript(source));

    let caught: ProcessFailedException | null = null;

    try {
      result.throw();
    } catch (error) {
      caught = error as ProcessFailedException;
    }

    expect(caught).toBeInstanceOf(ProcessFailedException);
    expect(caught!.result).toBe(result);
    expect(caught!.message).toContain('failed.');
    expect(caught!.message).toContain('Exit Code: 3');
    expect(caught!.message).toContain('to stdout');
    expect(caught!.message).toContain('to stderr');
  });

  it('throwIf(true) throws for a failed result', async () => {
    const result = await Process.run(nodeScript('process.exit(1);'));

    expect(() => result.throwIf(true)).toThrow(ProcessFailedException);
    expect(result.throwIf(false).exitCode()).toBe(1);
  });
});

describe('fluent options', () => {
  it('path() sets the working directory', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orchestr-process-')));

    try {
      const result = await Process.path(dir).run(nodeScript('console.log(process.cwd());'));

      expect(result.output()).toBe(`${dir}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('input() pipes data into stdin and closes it', async () => {
    const source =
      'let data = ""; process.stdin.on("data", (chunk) => (data += chunk)); ' +
      'process.stdin.on("end", () => console.log("got:" + data));';

    const text = await Process.input('Hello World').run(nodeScript(source));
    const numeric = await Process.input(42).run(nodeScript(source));

    expect(text.output()).toBe('got:Hello World\n');
    expect(numeric.output()).toBe('got:42\n');
  });

  it('env() sets variables and false removes an inherited one', async () => {
    process.env.ORCHESTR_REMOVED = 'should-vanish';

    try {
      const source =
        'console.log((process.env.ORCHESTR_SET ?? "missing") + "/" + (process.env.ORCHESTR_REMOVED ?? "removed") + "/" + (typeof process.env.PATH === "string" && process.env.PATH.length > 0));';

      const result = await Process.env({ ORCHESTR_SET: 'present', ORCHESTR_REMOVED: false }).run(nodeScript(source));

      expect(result.output()).toBe('present/removed/true\n');
    } finally {
      delete process.env.ORCHESTR_REMOVED;
    }
  });

  it('env() values are coerced to strings', async () => {
    const source = 'console.log(typeof process.env.ORCHESTR_NUM + ":" + process.env.ORCHESTR_NUM);';
    const result = await Process.env({ ORCHESTR_NUM: 7 }).run(nodeScript(source));

    expect(result.output()).toBe('string:7\n');
  });

  it('quietly() returns empty streams but still invokes output callbacks', async () => {
    const seen: string[] = [];
    const source = 'console.log("hidden out"); console.error("hidden err");';

    const result = await Process.quietly().run(nodeScript(source), (type, output) => {
      seen.push(`${type}:${output.trim()}`);
    });

    expect(result.output()).toBe('');
    expect(result.errorOutput()).toBe('');
    expect(result.seeInOutput('hidden out')).toBe(false);
    expect(seen).toEqual(expect.arrayContaining(['out:hidden out', 'err:hidden err']));
  });

  it('output callbacks receive incremental stdout and stderr', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const source = 'console.log("alpha"); console.error("beta"); setTimeout(() => console.log("gamma"), 20);';

    const result = await Process.run(nodeScript(source), (type, output) => {
      if (type === 'out') {
        stdout.push(output);
      } else {
        stderr.push(output);
      }
    });

    expect(result.output()).toBe('alpha\ngamma\n');
    expect(result.errorOutput()).toBe('beta\n');
    expect(stdout.join('')).toBe('alpha\ngamma\n');
    expect(stderr.join('')).toBe('beta\n');
  });

  it('output() fluent handler streams alongside run callbacks', async () => {
    const chunks: string[] = [];
    const result = await Process.output((type, output) => chunks.push(`${type}:${output.trim()}`)).run(
      nodeScript('console.log("from fluent");')
    );

    expect(result.output()).toBe('from fluent\n');
    expect(chunks).toEqual(['out:from fluent']);
  });

  it('supportsTty() reflects the platform and tty() runs without capturing', async () => {
    expect(Process.supportsTty()).toBe(process.platform !== 'win32');

    if (process.platform === 'win32') {
      return;
    }

    const result = await Process.tty().run(nodeScript('console.log("to tty");'));

    expect(result.successful()).toBe(true);
    // TTY output goes to the parent terminal, so nothing is captured.
    expect(result.output()).toBe('');
  });

  it('records the configured options for inspection', async () => {
    const pending = Process.path('/tmp').input('data').timeout(15).idleTimeout(5).env({ A: '1' }).command(['true']);

    expect(pending.getPath()).toBe('/tmp');
    expect(pending.getInput()).toBe('data');
    expect(pending.getTimeout()).toBe(15);
    expect(pending.getIdleTimeout()).toBe(5);
    expect(pending.getEnvironment()).toEqual({ A: '1' });
    expect(pending.getCommand()).toEqual(['true']);
    expect(pending.isQuiet()).toBe(false);
    expect(pending.isTty()).toBe(false);
  });
});
