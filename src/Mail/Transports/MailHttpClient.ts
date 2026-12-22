/**
 * MailHttpLike - the minimal HTTP surface the HTTP mail transports
 * (ses, postmark, resend) need.
 *
 * The shape mirrors Orchestr's own Http client factory (`withHeaders(...)`
 * `.post(url, data)`), so the container's `http` binding drops straight
 * in - which also means `Http.fake()` intercepts mail API calls in
 * tests. The `fetch` fallback keeps the transports usable without the
 * HTTP layer, and the config's `http` key is the injection seam for a
 * recording stub. Same argument the Pusher broadcaster makes (DRY/OCP):
 * depend on a contract, not on a concrete client.
 */

/** The response surface the transports read. */
export interface MailHttpResponseLike {
  status(): number;
  successful(): boolean;
  body(): string;
}

/** A pending request: the transports only ever POST JSON. */
export interface MailHttpPendingLike {
  post(url: string, data: any): Promise<MailHttpResponseLike>;
}

/** A client factory: headers first, then the post. */
export interface MailHttpLike {
  withHeaders(headers: Record<string, string>): MailHttpPendingLike;
}

/**
 * Parse a JSON response body, returning null when it is not JSON so
 * transports can report raw error text instead of a parse failure.
 */
export function parseJsonBody(body: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(body);

    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A global-fetch backed client for apps without (or before) the HTTP
 * subsystem - Node's fetch is what the `http` factory would drive anyway.
 */
export function fetchMailHttp(): MailHttpLike {
  return {
    withHeaders(headers: Record<string, string>): MailHttpPendingLike {
      return {
        async post(url: string, data: any): Promise<MailHttpResponseLike> {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(data),
          });

          const body = await response.text();

          return {
            status: () => response.status,
            successful: () => response.status >= 200 && response.status < 300,
            body: () => body,
          };
        },
      };
    },
  };
}
