/**
 * Slack HTTP boundary - the minimal request surface the slack/papertrail
 * drivers need, shared so both compose one client instead of duplicating it.
 *
 * The shape mirrors Orchestr's own Http client factory
 * (`withHeaders(...).post(url, data)`) so the container's `http` binding drops
 * straight in and `Http.fake()` intercepts these calls in tests. A `fetch`
 * fallback keeps the driver usable without the HTTP subsystem, and the config's
 * `client` key is the injection seam for a recording stub. Same contract-not-
 * implementation argument the mail transports make (DIP).
 */

export interface LogHttpResponseLike {
  status(): number;
  successful(): boolean;
  body(): string;
}

export interface LogHttpPendingLike {
  post(url: string, data: any): Promise<LogHttpResponseLike>;
}

export interface LogHttpClient {
  withHeaders(headers: Record<string, string>): LogHttpPendingLike;
}

/**
 * A global-fetch backed client for apps running before/without the HTTP layer -
 * Node's fetch is what the `http` factory would ultimately drive.
 */
export function fetchLogHttp(): LogHttpClient {
  return {
    withHeaders(headers: Record<string, string>): LogHttpPendingLike {
      return {
        async post(url: string, data: any): Promise<LogHttpResponseLike> {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(data),
          });

          const body = await response.text();

          return {
            status: () => response.status,
            successful: () => response.ok,
            body: () => body,
          };
        },
      };
    },
  };
}
