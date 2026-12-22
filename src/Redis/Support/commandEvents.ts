/**
 * Command event parameter sanitisation
 *
 * CommandExecuted events reach listeners, logs, and (when queued) JSON.
 * Before a command's arguments are attached to an event they pass through
 * here, which keeps the report *bounded*:
 *
 * - only the first `maxParameters` arguments are included,
 * - strings are truncated to `maxParameterLength` characters,
 * - the configured password/username/url are replaced with `[redacted]`
 *   wherever they appear, and
 * - payload strings - everything beyond the key position - are masked as
 *   `[payload]` unless `includePayloads` is on.
 *
 * Redis command *flags* (EX, NX, LIMIT, ...) and numeric arguments stay
 * visible because they describe the operation without leaking data.
 */

export interface CommandEventOptions {
  /** Include payload (value) strings in event parameters (default false) */
  includePayloads?: boolean;
  /** Maximum number of parameters reported per command (default 5) */
  maxParameters?: number;
  /** Maximum length of each reported string parameter (default 64) */
  maxParameterLength?: number;
}

export interface SanitizeOptions extends Required<CommandEventOptions> {
  /** Exact string values that must never surface (configured secrets) */
  secrets: string[];
}

const SCRIPT_COMMANDS = new Set(['eval', 'evalsha', 'script']);
const FLAG_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/**
 * Collect the configured secret strings of a connection so they can be
 * masked wherever they show up in a parameter list.
 */
export function collectSecrets(config: Record<string, any> | undefined): string[] {
  const secrets: string[] = [];

  for (const value of [config?.password, config?.username, config?.url]) {
    if (typeof value === 'string' && value !== '') {
      secrets.push(value);
    }
  }

  // A url embeds its credentials; redact those parts as stand-alone values
  // too, in case a command was built from the parsed pieces.
  const url = typeof config?.url === 'string' ? config.url : '';
  const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*:)?([^@/]*)@/i.exec(url);

  if (match && match[1] !== '') {
    secrets.push(match[1]);
  }

  return Array.from(new Set(secrets));
}

/**
 * Produce the bounded parameter list attached to a command event.
 */
export function sanitizeCommandParameters(command: string, parameters: any[], options: SanitizeOptions): any[] {
  const name = command.toLowerCase();
  const reported = parameters.slice(0, options.maxParameters);

  return reported.map((parameter, index) =>
    describeParameter(parameter, index, { ...options, scriptCommand: SCRIPT_COMMANDS.has(name) })
  );
}

function describeParameter(
  parameter: unknown,
  index: number,
  options: SanitizeOptions & { scriptCommand: boolean }
): unknown {
  if (parameter === null || parameter === undefined) {
    return parameter ?? null;
  }

  if (typeof parameter === 'number' || typeof parameter === 'boolean') {
    return parameter;
  }

  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(parameter)) {
    return `[bytes:${parameter.length}]`;
  }

  if (typeof parameter !== 'string') {
    // Objects/arrays (pipeline command lists, key sets) describe structure,
    // never contents, at the event boundary.
    return Array.isArray(parameter) ? `[array:${parameter.length}]` : '[object]';
  }

  if (options.secrets.includes(parameter)) {
    return '[redacted]';
  }

  if (options.scriptCommand && index === 0) {
    return `[script:${parameter.length}]`;
  }

  if (FLAG_PATTERN.test(parameter)) {
    return parameter;
  }

  if (index === 0 || options.includePayloads) {
    return truncate(parameter, options.maxParameterLength);
  }

  return '[payload]';
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, Math.max(0, maxLength - 1))}…` : value;
}
