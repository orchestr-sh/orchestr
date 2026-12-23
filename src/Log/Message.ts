/**
 * Message helpers - the one PSR-3 message pipeline
 *
 * Placeholder substitution and message/text coercion live here so the logger
 * (which interpolates on `log()`) and the formatters (which may re-interpolate
 * when a channel enables `replace_placeholders`) share a single implementation
 * (DRY). The `Logger` keeps thin static delegates onto these for its public
 * surface, so callers written against `Logger.interpolate` still work.
 */

/**
 * PSR-3 interpolation: every `{key}` whose key exists in context is replaced by
 * that value rendered as text; unknown placeholders and escaped `\{literal\}`
 * braces survive untouched.
 * Laravel: Psr\Log\LoggerInterface section 1.2 / Monolog's PsrLogMessageProcessor
 */
export function interpolate(message: string, context: Record<string, any>): string {
  return message.replace(/\\?\{(\w+)\}/g, (match, key: string) => {
    if (match.startsWith('\\')) {
      return match.slice(1);
    }

    if (!(key in context)) {
      return match;
    }

    return toText(context[key]);
  });
}

/**
 * Normalise a PSR-3 message (string|Stringable) onto text; thrown Errors render
 * as their own message so `Log.error(exception)` stays readable, and
 * Arrayable/Jsonable-shaped objects become text rather than `[object Object]`.
 */
export function toMessage(message: unknown): string {
  if (typeof message === 'string') {
    return message;
  }

  if (message instanceof Error) {
    return message.message || message.name;
  }

  if (message && typeof (message as any).toJson === 'function') {
    return String((message as any).toJson());
  }

  if (message && typeof (message as any).toArray === 'function') {
    return toText((message as any).toArray());
  }

  return toText(message);
}

/**
 * Render any context value as text for placeholder substitution.
 */
export function toText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }

  if (value === null) {
    return 'null';
  }

  if (value === undefined) {
    return '';
  }

  if (typeof value === 'object') {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }

  return String(value);
}
