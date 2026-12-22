/**
 * SendmailTransport - hands the serialized message to a local MTA.
 *
 * Mirrors Laravel's Illuminate\Mail\Transport\SendmailTransport (over
 * Symfony's sendmail transport): the configured binary is spawned with
 * its arguments - defaulting to `/usr/sbin/sendmail -t`, where `-t`
 * makes the binary read recipients from the message headers - and the
 * RFC 822 form of the rendered message (MailMessage::toMime()) is piped
 * to its stdin.
 *
 * Argument handling is deliberately safe: the command string is
 * tokenised into argv, the spawn uses `shell: false`, and no part of
 * the message is ever interpolated into the command line, so recipient
 * addresses and headers cannot smuggle extra arguments or shell
 * metacharacters. A non-zero exit (or a missing binary) surfaces as a
 * transport error naming the command.
 *
 * The `runner` config key is the injection seam for tests and exotic
 * hosts: it replaces the spawn boundary entirely.
 */

import { spawn } from 'child_process';
import type { Transport } from '@/Mail/Contracts/Transport';
import type { MailMessage } from '@/Mail/MailMessage';

/** What a sendmail invocation reports back. */
export interface SendmailResult {
  exitCode: number;
  stderr: string;
}

/** The spawn boundary: run `command args...`, feed stdin, await exit. */
export type SendmailRunner = (command: string, args: string[], input: string) => Promise<SendmailResult>;

export interface SendmailTransportConfig {
  /**
   * Binary (optionally with trailing arguments, Laravel's
   * `mail.sendmail` style: `/usr/sbin/sendmail -bs`). Defaults to
   * `/usr/sbin/sendmail`.
   */
  path?: string;

  /** Extra argv appended to the command, passed as a plain array. */
  args?: string[];

  /** Replace the child-process boundary (tests / custom environments). */
  runner?: SendmailRunner;

  /** Kill the write past this many milliseconds (0 disables). */
  timeout?: number;

  [key: string]: any;
}

/**
 * Split a command string into argv, honouring single/double quotes and
 * rejecting tokens carrying control characters - the safe argument
 * handling, before anything reaches the spawner.
 */
export function tokenizeSendmailCommand(command: string): string[] {
  if (/[\n\r\u0000]/u.test(command)) {
    throw new Error('Sendmail command may not contain newlines or NUL characters.');
  }

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;

  for (const char of command) {
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }

      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      started = true;

      continue;
    }

    if (/\s/u.test(char)) {
      if (started || current) {
        tokens.push(current);
        current = '';
        started = false;
      }

      continue;
    }

    current += char;
  }

  if (quote) {
    throw new Error(`Unbalanced quote in sendmail command [${command}].`);
  }

  if (started || current) {
    tokens.push(current);
  }

  for (const token of tokens) {
    if (/[\u0000-\u001f\u007f]/u.test(token)) {
      throw new Error(`Sendmail command argument [${token}] contains control characters.`);
    }
  }

  return tokens;
}

/**
 * The production runner: spawn without a shell, so argv goes to the
 * binary verbatim.
 */
const spawnRunner: SendmailRunner = (command, args, input) =>
  new Promise<SendmailResult>((resolve, reject) => {
    const child = spawn(command, args, { shell: false });

    let stderr = '';

    child.stdout.resume(); // discard, but keep the pipe draining
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (error: NodeJS.ErrnoException) => {
      reject(error);
    });

    child.on('close', (code) => {
      resolve({ exitCode: code ?? 0, stderr });
    });

    child.stdin.on('error', (error) => {
      reject(error);
    });

    child.stdin.end(input);
  });

export class SendmailTransport implements Transport {
  /** The binary and its argv, resolved from the config command string. */
  public readonly command: string;
  public readonly args: string[];

  protected runner: SendmailRunner;
  protected timeout: number;

  constructor(protected config: SendmailTransportConfig = {}) {
    const tokens = tokenizeSendmailCommand(config.path ?? '/usr/sbin/sendmail');

    if (tokens.length === 0) {
      throw new Error('The sendmail mail transport requires a binary path.');
    }

    this.command = tokens[0];
    this.args = [...tokens.slice(1), ...(config.args ?? [])];
    this.runner = config.runner ?? spawnRunner;
    this.timeout = config.timeout ?? 0;
  }

  async send(message: MailMessage): Promise<void> {
    const input = message.toMime();

    let result: SendmailResult;

    try {
      result = await this.invoke(input);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);

      throw new Error(
        `The sendmail mail transport could not run [${[this.command, ...this.args].join(' ')}]: ${reason}. ` +
          'Configure mail.mailers.sendmail.path (or inject a runner) to point at a sendmail-compatible binary.'
      );
    }

    if (result.exitCode !== 0) {
      throw new Error(
        `The sendmail binary [${this.command}] exited with code ${result.exitCode}. ` +
          (result.stderr ? `Output: ${result.stderr.trim()}` : 'It reported no output on stderr.')
      );
    }
  }

  /**
   * Run the binary, honouring the configured timeout when one is set.
   */
  protected async invoke(input: string): Promise<SendmailResult> {
    if (this.timeout <= 0) {
      return this.runner(this.command, this.args, input);
    }

    return await new Promise<SendmailResult>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out after ${this.timeout}ms`)), this.timeout);

      this.runner(this.command, this.args, input).then(
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }
}
