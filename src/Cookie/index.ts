/**
 * Cookie Module
 *
 * Laravel-compatible cookies: a `Cookie` value object with one serialisation
 * implementation, a `CookieJar` that builds cookies from the application's
 * defaults and queues them for the next response, the EncryptCookies
 * boundary that seals and authenticates cookie values, the middleware that
 * attaches the queue to responses, and the service provider wiring it all
 * into the container.
 */

// Core
export { Cookie, FOREVER_MINUTES, normaliseSameSite } from './Cookie';
export type { CookieOptions, CookieSameSite } from './Cookie';
export { CookieJar, COOKIE_DEFAULTS } from './CookieJar';
export type { CookieConfig } from './CookieJar';
export { CookieServiceProvider } from './CookieServiceProvider';
export { CookieValuePrefix } from './CookieValuePrefix';
export { serializeCookie, serializeCookies } from './serialize';

// Contracts
export type { CookieFactory } from './Contracts/Factory';
export type { CookieQueueingFactory } from './Contracts/QueueingFactory';

// Middleware
export {
  AddQueuedCookiesToResponse,
  makeAddQueuedCookiesToResponse,
  resolveCookieJar,
} from './Middleware/AddQueuedCookiesToResponse';
export { EncryptCookies, makeEncryptCookies, resolveEncryptCookies } from './Middleware/EncryptCookies';
export { EncryptCookiesMiddleware } from './Middleware/EncryptCookies';
