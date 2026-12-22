/**
 * Session Module
 *
 * Laravel-compatible sessions: a Store contract with array, file, cookie,
 * database and redis drivers, a SessionManager, the StartSession/VerifyCsrfToken
 * middleware and the session service provider. Forgery protection itself
 * lives in the framework HTTP layer (PreventRequestForgery); the CSRF
 * exports here are its compatibility aliases.
 */

// Core
export { SessionManager, SESSION_DEFAULTS } from './SessionManager';
export type { SessionConfig, SessionDriverFactory } from './SessionManager';
export { SessionServiceProvider } from './SessionServiceProvider';
export { TokenMismatchException } from './TokenMismatchException';

// Sessions table
export { SESSIONS_TABLE, SESSION_USER_AGENT_LIMIT, defineSessionsTable, sessionsMigrationStub } from './SessionTable';

// Contracts
export type { Store, SessionRequestDetails } from './Contracts/Store';

// Stores
export { BaseSessionStore } from './Stores/BaseSessionStore';
export type { SessionStoreConfig } from './Stores/BaseSessionStore';
export { PayloadSessionStore } from './Stores/PayloadSessionStore';
export type { PayloadSessionStoreConfig } from './Stores/PayloadSessionStore';
export { ArraySessionStore } from './Stores/ArraySessionStore';
export { FileSessionStore } from './Stores/FileSessionStore';
export { CookieSessionStore } from './Stores/CookieSessionStore';
export { DatabaseSessionStore } from './Stores/DatabaseSessionStore';
export { RedisSessionStore, REDIS_SESSION_RELEASE_SCRIPT } from './Stores/RedisSessionStore';
export type {
  DatabaseSessionStoreConfig,
  SessionDatabase,
  SessionGuardResolver,
  SessionTableConnection,
  SessionTableQuery,
} from './Stores/DatabaseSessionStore';
export type { RedisSessionClient, RedisSessionSource, RedisSessionStoreConfig } from './Stores/RedisSessionStore';

// Middleware
export { StartSession, makeStartSession, resolveSessionManager } from './Middleware/StartSession';
export { VerifyCsrfToken, makeVerifyCsrfToken, XSRF_COOKIE_NAME } from './Middleware/VerifyCsrfToken';
export type { CsrfOptions } from './Middleware/VerifyCsrfToken';
