/**
 * The slice of the request a store may want to record alongside the session
 * payload - the database driver keeps the origin columns Laravel's
 * DatabaseSessionHandler writes. Mirrors StartSession::setRequestOnHandler().
 */
export interface SessionRequestDetails {
  ip(): string | undefined | null;
  header(name: string): string | undefined | null;
}

/**
 * Store Contract
 *
 * Defines the interface every session store must satisfy: session data
 * access, lifecycle (start/save), regeneration, flash data and the CSRF
 * token. Drivers (array, file, cookie, database, redis) differ only in where
 * the payload lives - the contract keeps the middleware and facade free of
 * driver specifics (OCP), mirroring Illuminate\Contracts\Session\Session.
 *
 * Stores that read through I/O (the database driver) return a promise from
 * start(), which is all a caller has to await before touching the payload;
 * persistence is queued and drained through whenSaved(). Optional members
 * cover what only some drivers can do: offering the raw cookie payload,
 * recording request details and pruning expired storage.
 */
export interface Store {
  /**
   * Get the session ID
   * Laravel: Store::getId()
   */
  getId(): string;

  /**
   * Determine if the session has been started
   * Laravel: Store::isStarted()
   */
  isStarted(): boolean;

  /**
   * Load the session payload and make sure a CSRF token exists. Drivers
   * that read through I/O (the database driver) hand back the promise their
   * caller awaits; synchronous drivers return void.
   * Laravel: Store::start()
   */
  start(): void | Promise<void>;

  /**
   * Age the flash data and persist the session payload. Drivers that reach
   * outside the process queue the work rather than block on it: whenSaved()
   * reports when it has landed.
   * Laravel: Store::save()
   */
  save(): void;

  /**
   * Get all of the session data
   * Laravel: Store::all()
   */
  all(): Record<string, any>;

  /**
   * Get a value from the session using "dot" notation
   * Laravel: Store::get($key, $default)
   */
  get<T = any>(key: string, defaultValue?: T): T | undefined;

  /**
   * Put a value into the session using "dot" notation
   * Laravel: Store::put($key, $value) / Store::set()
   */
  put(key: string, value: any): void;

  /**
   * Alias of put()
   * Laravel: Store::set($key, $value)
   */
  set(key: string, value: any): void;

  /**
   * Determine if a session key exists and is not null
   * Laravel: Store::has($key)
   */
  has(key: string): boolean;

  /**
   * Determine if a session key is missing or null
   * Laravel: Store::missing($key)
   */
  missing(key: string): boolean;

  /**
   * Remove one or more items from the session
   * Laravel: Store::forget($key)
   */
  forget(key: string | string[]): void;

  /**
   * Remove all session data, keeping only the flash bookkeeping
   * Laravel: Store::flush()
   */
  flush(): void;

  /**
   * Regenerate the session ID (and CSRF token), keeping the session data
   * and discarding the old session's storage. Authentication flows call
   * this so a pre-login session ID cannot be reused as the authenticated
   * one (session fixation).
   * Laravel: Store::regenerate()
   */
  regenerate(): void;

  /**
   * Destroy the session: clear its data and its ID
   * Laravel: Store::invalidate()
   */
  invalidate(): void;

  /**
   * Put a key in the session that is available for one subsequent request
   * only
   * Laravel: Store::flash($key, $value)
   */
  flash(key: string, value?: any): void;

  /**
   * Flash an input array as the next request's old input
   * Laravel: Store::flashInput($input)
   */
  flashInput(input: Record<string, any>): void;

  /**
   * Read the flashed old input, optionally one dot-notation key with a
   * default
   * Laravel: Store::getOldInput($key, $default)
   */
  getOldInput<T = any>(key?: string | null, defaultValue?: T): T | Record<string, any>;

  /**
   * Keep the current flash data (old and new) alive for one more request
   * Laravel: Store::reflash()
   */
  reflash(): void;

  /**
   * Keep the given flash keys alive for one more request by moving them
   * out of the expiring set into the pending one
   * Laravel: Store::keep($keys)
   */
  keep(keys?: string | string[]): void;

  /**
   * Forget the keys flashed for the previous request and roll the pending
   * flash keys into the expiring set; save() calls it automatically
   * Laravel: Store::ageFlashData()
   */
  ageFlashData(): void;

  /**
   * Get the CSRF token, generating one the first time it is needed
   * Laravel: Store::token()
   */
  token(): string;

  /**
   * Replace the CSRF token with a freshly generated one
   * Laravel: Store::regenerateToken()
   */
  regenerateToken(): string;

  /**
   * The value stored in the session cookie for this session: the session
   * ID for ID-carrying drivers, the signed payload for the cookie driver
   */
  getCookieValue(): string;

  /**
   * Offer the raw cookie payload to a store that carries its session data
   * in the cookie itself (the cookie driver); called before start()
   */
  loadRawPayload?(raw: string): void;

  /**
   * Hand the running request to a store that records where the session came
   * from (the database driver's ip_address/user_agent columns); called
   * before start(). Laravel: Store::setRequestOnHandler()
   */
  setRequest?(request: SessionRequestDetails): void;

  /**
   * Delete stored sessions that have outlived the lifetime and report how
   * many went away. The one pruning entry point both the write lottery and
   * `session:garbage-collect` use.
   * Laravel: DatabaseSessionHandler::gc()
   */
  gc?(seconds?: number): number | Promise<number>;

  /**
   * Resolve once everything save() has queued has reached storage, rejecting
   * with the first failure it recorded. Stores that persist synchronously have
   * nothing queued, which is why the base store answers immediately.
   */
  whenSaved(): Promise<void>;
}
