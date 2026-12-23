import { RedirectResponse } from '@/Routing/Responses/RedirectResponse';
import { Collection } from '@/Support/Collection';
import { Str } from '@/Support/Str';
import { Stringable } from '@/Support/Stringable';
import { applyConditionable, type ConditionableInstance } from '@/Support/Traits/Conditionable';
import { Macroable } from '@/Support/Traits/Macroable';

/**
 * Anything Uri can be built from: a raw string or an object stringifying to
 * one (including another Uri)
 * Laravel: UriInterface|Stringable|string
 */
export type UriInput = string | Uri | { toString(): string };

/**
 * The slice of Illuminate\Routing\UrlGenerator that Uri's route-building
 * statics need; satisfied structurally by UrlGenerator
 */
export interface UriUrlGenerator {
  to(path: string, extra?: any, secure?: boolean | null): string;
  route(name: string, parameters?: any, absolute?: boolean): string;
  signedRoute(name: string, parameters?: any, expiration?: number | Date | null, absolute?: boolean): string;
  temporarySignedRoute(name: string, expiration: number | Date, parameters?: any, absolute?: boolean): string;
  action(action: any, parameters?: any, absolute?: boolean): string;
}

/**
 * Immutable component snapshot of a URI reference (RFC 3986)
 */
interface UriComponents {
  scheme: string | null;
  /** raw `user:pass` segment of the authority, percent-encoded as carried */
  userInfo: string | null;
  /** IPv6 literals keep their brackets; hosts are lowercased */
  host: string | null;
  port: number | null;
  /** whether the reference carried an `//` separator at all */
  hasAuthority: boolean;
  path: string;
  /** null means "no query", '' means the bare `?` form */
  query: string | null;
  /** null means "no fragment", '' means the bare `#` form */
  fragment: string | null;
}

/** ports matching their scheme's default are dropped, like league/uri */
const DEFAULT_PORTS: Record<string, number> = {
  http: 80,
  https: 443,
  ws: 80,
  wss: 443,
  ftp: 21,
};

/** RFC 3986 Appendix B: splitting a reference never fails, it just spreads */
const REFERENCE_PATTERN = /^(?:([A-Za-z][A-Za-z0-9+.-]*):)?(\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#([\s\S]*))?$/;

/** characters a registered hostname may hold */
const HOST_CHARACTERS = /^[A-Za-z0-9\-._~!$&'()*+,;=%]+$/;

/** an IPv6 literal body: hex groups, colons, optional embedded IPv4, %zone */
const IPV6_BODY = /^[0-9A-Fa-f:.]+(?:%[0-9A-Za-z._\-~]+)?$/;

/** bracket-notation query keys, PHP parse_str / league QueryString style */
const QUERY_KEY_SHAPE = /^([^[\]]*)((?:\[[^[\]]*\])*)$/;

/**
 * Percent-decode leniently: `+` becomes a space (PHP urldecode), valid %xx
 * escapes resolve, and malformed sequences are left as they stand instead of
 * throwing.
 */
function urlDecode(value: string): string {
  const plusReplaced = value.replace(/\+/g, ' ');

  try {
    return decodeURIComponent(plusReplaced);
  } catch {
    return plusReplaced.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
}

/**
 * Percent-encode every byte outside RFC 3986's unreserved set, the way
 * http_build_query does with PHP_QUERY_RFC3986 (space becomes %20).
 */
function encodeRfc3986(value: string): string {
  let encoded = '';

  for (const byte of Buffer.from(value, 'utf8')) {
    const char = String.fromCharCode(byte);

    if (/[A-Za-z0-9\-._~]/.test(char)) {
      encoded += char;
    } else {
      encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }

  return encoded;
}

/**
 * Encode the characters a userinfo segment cannot carry verbatim, leaving
 * already-valid percent escapes intact.
 */
function encodeComponent(value: string, allowed: RegExp): string {
  let encoded = '';

  for (let i = 0; i < value.length; i++) {
    const char = value[i];

    if (char === '%' && /^[0-9A-Fa-f]{2}$/.test(value.slice(i + 1, i + 3))) {
      encoded += value.slice(i, i + 3);
      i += 2;
      continue;
    }

    if (allowed.test(char)) {
      encoded += char;
      continue;
    }

    for (const byte of Buffer.from(char, 'utf8')) {
      encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }

  return encoded;
}

/**
 * Read a port out of the digits following a host's colon, dropping scheme
 * defaults and refusing nonsense instead of throwing.
 */
function normalizePort(scheme: string | null, digits: string): number | null {
  if (digits === '' || !/^\d+$/.test(digits)) {
    return null;
  }

  const port = Number(digits);

  if (port === 0 || port > 65535 || (scheme !== null && DEFAULT_PORTS[scheme] === port)) {
    return null;
  }

  return port;
}

/**
 * Split `user:pass@host:port` defensively. Backslashes act as slashes (as
 * browsers treat them for server-authority references), malformed ports are
 * dropped, and bracketed IPv6 literals are validated rather than trusted.
 */
function parseAuthority(
  authority: string,
  scheme: string | null
): { userInfo: string | null; host: string | null; port: number | null; spill: string } {
  const normalized = authority.replace(/\\/g, '/');
  const spillAt = normalized.indexOf('/');
  const hostPortRegion = spillAt === -1 ? normalized : normalized.slice(0, spillAt);
  const spill = spillAt === -1 ? '' : normalized.slice(spillAt);

  const at = hostPortRegion.lastIndexOf('@');
  const userInfo = at === -1 ? null : hostPortRegion.slice(0, at);
  let hostPort = at === -1 ? hostPortRegion : hostPortRegion.slice(at + 1);

  let host: string | null = null;
  let port: number | null = null;

  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');

    if (close === -1) {
      // An unbalanced IPv6 bracket: no usable host survives the parse.
      return { userInfo, host: null, port: null, spill };
    }

    const literal = hostPort.slice(1, close);

    if (!IPV6_BODY.test(literal)) {
      return { userInfo, host: null, port: null, spill };
    }

    host = `[${literal.toLowerCase()}]`;
    hostPort = hostPort.slice(close + 1);

    if (hostPort === '') {
      return { userInfo, host, port, spill };
    }

    if (!hostPort.startsWith(':') || !/^:\d*$/.test(hostPort)) {
      // Junk after the literal: keep the host, drop the unreadable port.
      return { userInfo, host, port: null, spill };
    }

    port = normalizePort(scheme, hostPort.slice(1));

    return { userInfo, host, port, spill };
  }

  const colon = hostPort.indexOf(':');

  if (colon === -1) {
    host = hostPort;
  } else {
    host = hostPort.slice(0, colon);
    port = normalizePort(scheme, hostPort.slice(colon + 1));
  }

  if (host === '') {
    host = null;
  } else if (!HOST_CHARACTERS.test(host)) {
    return { userInfo, host: null, port: null, spill };
  } else {
    host = host.toLowerCase();
  }

  return { userInfo, host, port, spill };
}

/**
 * Split a URI reference into its components without ever throwing.
 */
function parseUri(input: string): UriComponents {
  const match = REFERENCE_PATTERN.exec(input) ?? [];

  const scheme = match[1] ? match[1].toLowerCase() : null;
  const hasAuthority = match[2] !== undefined;
  let path = match[4] ?? '';
  let userInfo: string | null = null;
  let host: string | null = null;
  let port: number | null = null;

  if (hasAuthority) {
    const authority = parseAuthority(match[3] ?? '', scheme);

    userInfo = authority.userInfo;
    host = authority.host;
    port = authority.port;

    if (authority.spill !== '') {
      path = authority.spill + path;
    }

    // Once an authority is present the path must be absolute or empty.
    if (path !== '' && !path.startsWith('/')) {
      path = `/${path}`;
    }
  }

  return {
    scheme,
    userInfo,
    host,
    port,
    hasAuthority,
    path,
    query: match[5] !== undefined ? match[5] : null,
    fragment: match[6] !== undefined ? match[6] : null,
  };
}

/**
 * Recompose the RFC 3986 serialization of parsed components.
 */
function composeUri(components: UriComponents): string {
  let out = components.scheme !== null ? `${components.scheme}:` : '';

  if (components.hasAuthority || components.userInfo !== null || components.host !== null || components.port !== null) {
    out += `//${buildAuthority(components)}`;
  }

  out += components.path;

  if (components.query !== null) {
    out += `?${components.query}`;
  }

  if (components.fragment !== null) {
    out += `#${components.fragment}`;
  }

  return out;
}

function buildAuthority(components: UriComponents): string {
  let authority = '';

  if (components.userInfo !== null && components.userInfo !== '') {
    authority += `${components.userInfo}@`;
  }

  if (components.host !== null) {
    authority += components.host;
  }

  if (components.port !== null) {
    authority += `:${components.port}`;
  }

  return authority;
}

/**
 * Walk (creating as needed) to the container addressed by the leading
 * segments of a bracket-notation query key.
 */
function descendContainer(
  root: Record<string, any>,
  base: string,
  props: string[]
): { container: any; lastKey: string } {
  const containerish = (next: string): any[] | Record<string, any> => (next === '' || /^\d+$/.test(next) ? [] : {});

  if (root[base] === undefined || root[base] === null || typeof root[base] !== 'object') {
    root[base] = containerish(props[0]);
  }

  let node = root[base];

  for (let i = 0; i < props.length - 1; i++) {
    const prop = props[i];
    const next = props[i + 1];

    if (prop === '') {
      // `a[][b]` appends the next container at the next free index.
      const created = containerish(next);

      node.push(created);
      node = created;
      continue;
    }

    const child = node[prop];

    if (child === undefined || child === null || typeof child !== 'object') {
      node[prop] = containerish(next);
    }

    node = node[prop];
  }

  return { container: node, lastKey: props[props.length - 1] };
}

/**
 * Assign one pair into the result, folding repeated keys into lists the way
 * league's QueryString::extract does.
 */
function assignQueryValue(container: any, key: string, value: any): void {
  if (key === '') {
    container.push(value);
    return;
  }

  const existing = container[key];

  if (existing === undefined) {
    container[key] = value;
    return;
  }

  if (Array.isArray(existing)) {
    existing.push(value);
    return;
  }

  if (typeof existing === 'object' && existing !== null) {
    container[key] = value;
    return;
  }

  container[key] = [existing, value];
}

/**
 * Parse a raw query string into PHP request-array shape: bracket nesting,
 * `a[]` pushes, repeated keys folding into lists, bare names as empty
 * strings, and dots kept as literal key characters.
 * Laravel: league QueryString::extract (used by UriQueryString::toArray)
 */
export function parseQueryString(query: string): Record<string, any> {
  const result: Record<string, any> = {};

  for (const pair of query.split('&')) {
    if (pair === '') {
      continue;
    }

    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);

    if (rawKey === '') {
      continue;
    }

    // Keys decode first: http_build_query writes brackets as %5B/%5D and
    // parse_str only nests after the escape is resolved.
    const key = urlDecode(rawKey);
    const value = urlDecode(rawValue);
    const shape = QUERY_KEY_SHAPE.exec(key);

    if (shape === null || shape[1] === '') {
      // A key the bracket grammar cannot read (or one starting with `[`) is
      // stored verbatim under its decoded name.
      assignQueryValue(result, key, value);
      continue;
    }

    const base = shape[1];
    const props =
      shape[2] === '' ? [] : (shape[2].match(/\[([^[\]]*)\]/g) ?? []).map((bracketed) => bracketed.slice(1, -1));

    if (props.length === 0) {
      assignQueryValue(result, base, value);
      continue;
    }

    const { container, lastKey } = descendContainer(result, base, props);

    assignQueryValue(container, lastKey, value);
  }

  return result;
}

/**
 * Serialize a parsed request array back into a query string the way
 * http_build_query does with PHP_QUERY_RFC3986: brackets around nested keys,
 * nulls dropped, booleans cast to 1/0.
 * Laravel: Arr::query
 */
export function buildQueryString(parameters: Record<string, any>): string {
  const pairs: string[] = [];

  const append = (key: string, value: any): void => {
    if (value === null || value === undefined) {
      return;
    }

    if (typeof value === 'object') {
      const entries = Object.entries(value);

      if (entries.length === 0) {
        return;
      }

      for (const [child, childValue] of entries) {
        append(`${key}[${child}]`, childValue);
      }

      return;
    }

    const scalar = typeof value === 'boolean' ? (value ? '1' : '0') : String(value);

    pairs.push(`${encodeRfc3986(key)}=${encodeRfc3986(scalar)}`);
  };

  for (const [key, value] of Object.entries(parameters)) {
    append(key, value);
  }

  return pairs.join('&');
}

/**
 * `data_get` over dot-notation keys with literal `*` segments, matching the
 * Arr semantics Uri's query manipulation relies on.
 */
function queryDataGet(target: Record<string, any>, key: string): any {
  let node: any = target;

  for (const segment of key.split('.')) {
    if (node === undefined || node === null || typeof node !== 'object') {
      return null;
    }

    node = node[segment];
  }

  return node === undefined ? null : node;
}

/**
 * `Arr::set` with dot-notation keys; asterisks stay literal key names.
 */
function queryDataSet(target: Record<string, any>, key: string, value: any): void {
  const segments = key.split('.');
  let node: any = target;

  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i];

    if (node[segment] === undefined || node[segment] === null || typeof node[segment] !== 'object') {
      node[segment] = {};
    }

    node = node[segment];
  }

  node[segments[segments.length - 1]] = value;
}

/**
 * `Arr::forget` for one dot-notation key.
 */
function queryDataForget(target: Record<string, any>, key: string): void {
  const segments = key.split('.');
  let node: any = target;

  for (let i = 0; i < segments.length - 1; i++) {
    node = node?.[segments[i]];

    if (node === undefined || node === null || typeof node !== 'object') {
      return;
    }
  }

  delete node[segments[segments.length - 1]];
}

/**
 * UrlRoutable-style objects bind to the query as their route key.
 */
function resolveRouteKeys(value: any): any {
  if (value !== null && typeof value === 'object' && typeof value.getRouteKey === 'function') {
    return value.getRouteKey();
  }

  return value;
}

/**
 * UriQueryString - the query component of a Uri, read like a data bag
 * Illuminate\Support\UriQueryString
 *
 * The raw string is preserved byte-for-byte (so signed URLs survive a Uri
 * round-trip); the parsed view follows PHP request-array semantics.
 */
export class UriQueryString {
  private parsed?: Record<string, any>;

  constructor(protected uri: Uri) {}

  /**
   * All query parameters, or a dot-notation subset
   * Laravel: UriQueryString::all()
   */
  all(keys?: string | string[]): Record<string, any> {
    const query = this.toArray();

    if (!keys) {
      return query;
    }

    const results: Record<string, any> = {};

    for (const key of Array.isArray(keys) ? keys : [keys]) {
      queryDataSet(results, key, queryDataGet(query, key));
    }

    return results;
  }

  /**
   * Read one query parameter by dot-notation key
   * Laravel: UriQueryString::get()
   */
  get(key?: string | null, defaultValue: any = null): any {
    if (key === null || key === undefined || key === '') {
      return this.toArray();
    }

    const value = queryDataGet(this.toArray(), key);

    return value === null ? defaultValue : value;
  }

  /**
   * Determine whether every given key has a non-null value
   * Laravel: InteractsWithData::has()
   */
  has(keys: string | string[]): boolean {
    const query = this.toArray();

    for (const key of Array.isArray(keys) ? keys : [keys]) {
      if (queryDataGet(query, key) === null) {
        return false;
      }
    }

    return true;
  }

  /**
   * Determine whether any of the given keys has a non-null value
   * Laravel: InteractsWithData::hasAny()
   */
  hasAny(keys: string | string[]): boolean {
    const query = this.toArray();

    return (Array.isArray(keys) ? keys : [keys]).some((key) => queryDataGet(query, key) !== null);
  }

  /**
   * Determine whether the given key is absent or null
   * Laravel: InteractsWithData::missing()
   */
  missing(key: string): boolean {
    return queryDataGet(this.toArray(), key) === null;
  }

  /**
   * The parameter cast to int the way PHP's (int) would
   * Laravel: InteractsWithData::integer()
   */
  integer(key?: string | null, defaultValue: any = null): number {
    const value = key === undefined || key === null ? this.toArray() : this.get(key);
    const resolved = value === null || value === undefined || value === '' ? defaultValue : value;

    return UriQueryString.toInt(resolved);
  }

  private static toInt(value: any): number {
    if (value === null || value === undefined) {
      return 0;
    }

    if (typeof value === 'boolean') {
      return value ? 1 : 0;
    }

    if (typeof value === 'number') {
      return Number.isFinite(value) ? Math.trunc(value) : 0;
    }

    const leading = /^[-+]?\d+/.exec(String(value));

    return leading === null ? 0 : parseInt(leading[0], 10);
  }

  /**
   * The raw (still percent-encoded) query string
   * Laravel: UriQueryString::value()
   */
  value(): string {
    return this.uri.rawQuery();
  }

  /**
   * The query string with percent escapes resolved
   * Laravel: UriQueryString::decode()
   */
  decode(): string {
    return urlDecode(this.value());
  }

  /**
   * The parsed parameter bag
   * Laravel: UriQueryString::toArray()
   */
  toArray(): Record<string, any> {
    if (this.parsed === undefined) {
      this.parsed = parseQueryString(this.value());
    }

    return this.parsed;
  }

  toString(): string {
    return this.value();
  }

  toJSON(): string {
    return this.value();
  }
}

/**
 * Uri - an immutable, Laravel-style URI value object
 * Illuminate\Support\Uri
 *
 * PHP builds this on league/uri; this port carries its own RFC 3986 parser
 * and serializer instead. Parsing never throws: malformed authorities (bad
 * ports, stray backslashes, unbalanced IPv6 brackets) degrade to missing
 * components rather than runtime errors, and relative references keep their
 * shape. `with*`/`without*` methods always answer a new Uri, so the original
 * value is never mutated.
 */
export class Uri extends Macroable {
  /**
   * The URL generator resolver backing the route-building statics; the
   * Router installs it so applications can call Uri::route(...) etc.
   * Laravel: Uri::$urlGeneratorResolver
   */
  private static urlGeneratorResolver: (() => UriUrlGenerator) | null = null;

  private components: UriComponents;

  constructor(uri: UriInput = '') {
    super();
    this.components = parseUri(uri instanceof Uri ? uri.toString() : String(uri));
  }

  /**
   * Adopt an already-parsed component snapshot without a string round-trip,
   * which is how the immutable mutators build their new values
   */
  private static fromComponents(components: UriComponents): Uri {
    const uri = new Uri();

    uri.components = components;

    return uri;
  }

  /**
   * Create a new URI instance
   * Laravel: Uri::of()
   */
  static of(uri: UriInput = ''): Uri {
    return new this(uri);
  }

  /**
   * Alias of of(), spelling the construction intent
   * Laravel: Uri::of()
   */
  static create(uri: UriInput = ''): Uri {
    return this.of(uri);
  }

  /**
   * Alias of of(), reading `Uri.from(string)`
   * Laravel: Uri::of()
   */
  static from(uri: UriInput = ''): Uri {
    return this.of(uri);
  }

  /**
   * Get a URI instance of an absolute URL for the given path
   * Laravel: Uri::to()
   */
  static to(path: string): Uri {
    return new this(Uri.generator().to(path));
  }

  /**
   * Get a URI instance for a named route
   * Laravel: Uri::route()
   */
  static route(name: string, parameters: any = {}, absolute: boolean = true): Uri {
    return new this(Uri.generator().route(name, parameters, absolute));
  }

  /**
   * Create a signed route URI instance for a named route
   * Laravel: Uri::signedRoute()
   */
  static signedRoute(
    name: string,
    parameters: any = {},
    expiration: number | Date | null = null,
    absolute: boolean = true
  ): Uri {
    return new this(Uri.generator().signedRoute(name, parameters, expiration, absolute));
  }

  /**
   * Create a temporary signed route URI instance for a named route
   * Laravel: Uri::temporarySignedRoute()
   */
  static temporarySignedRoute(
    name: string,
    expiration: number | Date,
    parameters: any = {},
    absolute: boolean = true
  ): Uri {
    return this.signedRoute(name, parameters, expiration, absolute);
  }

  /**
   * Get a URI instance for a controller action
   * Laravel: Uri::action()
   */
  static action(action: any, parameters: any = {}, absolute: boolean = true): Uri {
    return new this(Uri.generator().action(action, parameters, absolute));
  }

  /**
   * Set the URL generator resolver
   * Laravel: Uri::setUrlGeneratorResolver()
   */
  static setUrlGeneratorResolver(resolver: (() => UriUrlGenerator) | null): void {
    Uri.urlGeneratorResolver = resolver;
  }

  private static generator(): UriUrlGenerator {
    if (Uri.urlGeneratorResolver === null) {
      throw new Error('Uri: no URL generator resolver is set. Boot the routing layer (RouteServiceProvider) first.');
    }

    return Uri.urlGeneratorResolver();
  }

  /**
   * Get the URI's authority (user:pass@host:port), or null when absent
   * Laravel: Uri::authority()
   */
  authority(): string | null {
    if (
      !this.components.hasAuthority &&
      this.components.userInfo === null &&
      this.components.host === null &&
      this.components.port === null
    ) {
      return null;
    }

    const authority = buildAuthority(this.components);

    return authority === '' ? null : authority;
  }

  /**
   * Get the URI's scheme
   * Laravel: Uri::scheme()
   */
  scheme(): string | null {
    return this.components.scheme;
  }

  /**
   * Get the user from the URI; with true, the whole user info segment
   * Laravel: Uri::user()
   */
  user(withPassword: boolean = false): string | null {
    if (this.components.userInfo === null || this.components.userInfo === '') {
      return null;
    }

    if (withPassword) {
      return this.components.userInfo;
    }

    const colon = this.components.userInfo.indexOf(':');
    const user = colon === -1 ? this.components.userInfo : this.components.userInfo.slice(0, colon);

    return user === '' ? null : urlDecode(user);
  }

  /**
   * Get the password from the URI
   * Laravel: Uri::password()
   */
  password(): string | null {
    if (this.components.userInfo === null) {
      return null;
    }

    const colon = this.components.userInfo.indexOf(':');

    if (colon === -1 || colon === this.components.userInfo.length - 1) {
      return null;
    }

    return urlDecode(this.components.userInfo.slice(colon + 1));
  }

  /**
   * Get the URI's host; IPv6 literals keep their brackets
   * Laravel: Uri::host()
   */
  host(): string | null {
    return this.components.host;
  }

  /**
   * Get the URI's port (scheme defaults are normalized away)
   * Laravel: Uri::port()
   */
  port(): number | null {
    return this.components.port;
  }

  /**
   * Get the URI's origin: scheme://host[:port] for hierarchical URLs;
   * opaque origins (relative paths, mailto:, file://) answer null
   * Laravel: Uri::origin()
   */
  origin(): string | null {
    if (this.components.scheme === null || this.components.host === null) {
      return null;
    }

    const port = this.components.port === null ? '' : `:${this.components.port}`;

    return `${this.components.scheme}://${this.components.host}${port}`;
  }

  /**
   * Get the URI's path; empty or missing paths answer a single "/"
   * Laravel: Uri::path()
   */
  path(): string {
    const path = this.components.path.replace(/^\/+/, '').replace(/\/+$/, '');

    return path === '' ? '/' : path;
  }

  /**
   * The path split into segments; an empty path gives an empty collection
   * Laravel: Uri::pathSegments()
   */
  pathSegments(): Collection<string> {
    const path = this.path();

    return path === '/' ? new Collection<string>([]) : new Collection<string>(path.split('/'));
  }

  /**
   * Get the URI's query string as a data bag
   * Laravel: Uri::query()
   */
  query(): UriQueryString {
    return new UriQueryString(this);
  }

  /**
   * Get the URI's fragment
   * Laravel: Uri::fragment()
   */
  fragment(): string | null {
    return this.components.fragment;
  }

  /**
   * Specify the scheme of the URI
   * Laravel: Uri::withScheme()
   */
  withScheme(scheme: string | null): Uri {
    const normalized = scheme === null || scheme === undefined ? '' : String(scheme).replace(/:\/\//, '').toLowerCase();

    return this.rebuild({ scheme: normalized === '' ? null : normalized });
  }

  /**
   * Specify the user (and optional password) of the URI
   * Laravel: Uri::withUser()
   */
  withUser(user: string | null, password?: string | null): Uri {
    if (user === null || user === undefined) {
      return this.rebuild({ userInfo: null });
    }

    const encodedUser = encodeComponent(String(user), /^[A-Za-z0-9\-._~!$&'()*+,;=]*$/);

    if (password === null || password === undefined) {
      return this.rebuild({ userInfo: encodedUser, hasAuthority: true });
    }

    const encodedPassword = encodeComponent(String(password), /^[A-Za-z0-9\-._~!$&'()*+,;=]*$/);

    return this.rebuild({ userInfo: `${encodedUser}:${encodedPassword}`, hasAuthority: true });
  }

  /**
   * Specify the host of the URI; bare IPv6 literals gain their brackets
   * Laravel: Uri::withHost()
   */
  withHost(host: string | null): Uri {
    if (host === null || host === undefined) {
      return this.rebuild({ host: null, hasAuthority: true });
    }

    let value = String(host).toLowerCase();

    if (value.includes(':') && !value.startsWith('[')) {
      value = `[${value}]`;
    }

    const bracketed = /^\[([^\]]*)\]$/.exec(value);

    if (bracketed !== null) {
      value = IPV6_BODY.test(bracketed[1]) ? `[${bracketed[1]}]` : '';
    } else if (value !== '' && !HOST_CHARACTERS.test(value)) {
      value = encodeComponent(value, /^[A-Za-z0-9\-._~!$&'()*+,;=%]$/);
    }

    return this.rebuild({ host: value === '' ? null : value, hasAuthority: true });
  }

  /**
   * Specify the port of the URI; scheme defaults and invalid numbers drop it
   * Laravel: Uri::withPort()
   */
  withPort(port: number | null): Uri {
    let resolved: number | null = null;

    if (port !== null && port !== undefined && Number.isInteger(port) && port > 0 && port <= 65535) {
      const scheme = this.components.scheme;

      resolved = scheme !== null && DEFAULT_PORTS[scheme] === port ? null : port;
    }

    return this.rebuild({ port: resolved, hasAuthority: true });
  }

  /**
   * Specify the path of the URI (a leading slash is added when missing)
   * Laravel: Uri::withPath()
   */
  withPath(path: string): Uri {
    return this.rebuild({ path: Str.start(String(path), '/') });
  }

  /**
   * Merge (or replace) query parameters with PHP Arr::set dot semantics;
   * UrlRoutable-style values bind by route key, and an empty result drops
   * the "?" separator entirely
   * Laravel: Uri::withQuery()
   */
  withQuery(query: Record<string, any>, merge: boolean = true): Uri {
    const newQuery: Record<string, any> = merge ? this.query().toArray() : {};

    for (const [key, value] of Object.entries(query)) {
      queryDataSet(newQuery, key, resolveRouteKeys(value));
    }

    return this.rebuild({ query: buildQueryString(newQuery) || null });
  }

  /**
   * Merge query parameters that are not already present
   * Laravel: Uri::withQueryIfMissing()
   */
  withQueryIfMissing(query: Record<string, any>): Uri {
    const currentQuery = this.query();
    const missing: Record<string, any> = {};

    for (const [key, value] of Object.entries(query)) {
      if (currentQuery.missing(key)) {
        missing[key] = value;
      }
    }

    return this.withQuery(missing);
  }

  /**
   * Push value(s) onto the end of a query parameter, deduplicating lists
   * Laravel: Uri::pushOntoQuery()
   */
  pushOntoQuery(key: string, value: any): Uri {
    const current = queryDataGet(this.query().toArray(), key);
    const values = (Array.isArray(value) ? value : [value]).map(resolveRouteKeys);

    let merged: any;

    if (Array.isArray(current)) {
      const combined = [...current.map(resolveRouteKeys), ...values];

      merged = combined.filter((item, index) => combined.indexOf(item) === index);
    } else if (current !== null && typeof current === 'object') {
      merged = { ...current };

      let index = 0;

      while (Object.hasOwn(merged, String(index))) {
        index++;
      }

      for (const item of values) {
        merged[String(index++)] = item;
      }
    } else if (current !== null && current !== undefined) {
      merged = [current, ...values];
    } else {
      merged = values;
    }

    return this.withQuery({ [key]: merged });
  }

  /**
   * Remove the given (dot-notation) query parameters
   * Laravel: Uri::withoutQuery()
   */
  withoutQuery(keys: string | string[]): Uri {
    const remaining = this.query().toArray();

    for (const key of Array.isArray(keys) ? keys : [keys]) {
      queryDataForget(remaining, key);
    }

    return this.replaceQuery(remaining);
  }

  /**
   * Replace the query parameters wholesale
   * Laravel: Uri::replaceQuery()
   */
  replaceQuery(query: Record<string, any>): Uri {
    return this.withQuery(query, false);
  }

  /**
   * Specify the fragment of the URI
   * Laravel: Uri::withFragment()
   */
  withFragment(fragment: string | null): Uri {
    return this.rebuild({ fragment: fragment === null || fragment === undefined ? null : String(fragment) });
  }

  /**
   * Remove the fragment from the URI
   * Laravel: Uri::withoutFragment()
   */
  withoutFragment(): Uri {
    return this.rebuild({ fragment: null });
  }

  /**
   * Remove the user info from the URI
   * Laravel: league withUserInfo(null)
   */
  withoutUserInfo(): Uri {
    return this.rebuild({ userInfo: null });
  }

  /**
   * Determine whether the URI's path (or full value) matches the given
   * `*` wildcard pattern(s), the way Request::is reads paths
   * Laravel: Str::is
   */
  is(patterns: string | string[]): boolean {
    return Str.is(patterns, this.path()) || Str.is(patterns, this.value());
  }

  /**
   * Determine whether this URI points at the same resource as the other
   * Laravel: league URI comparison
   */
  matches(other: UriInput): boolean {
    return this.value() === Uri.of(other).value();
  }

  /**
   * Create a redirect HTTP response for this URI
   * Laravel: Uri::redirect()
   */
  redirect(status: number = 302, headers: Record<string, string> = {}): RedirectResponse {
    return new RedirectResponse(this.value(), status, headers);
  }

  /**
   * Answer the redirect response that represents this URI as an HTTP outcome
   * Laravel: Uri::toResponse()
   */
  toResponse(_request?: unknown): RedirectResponse {
    return this.redirect();
  }

  /**
   * Get the URI as a string of HTML
   * Laravel: Uri::toHtml()
   */
  toHtml(): string {
    return this.value();
  }

  /**
   * Get the URI as a Stringable instance
   * Laravel: Uri::toStringable()
   */
  toStringable(): Stringable {
    return new Stringable(this.value());
  }

  /**
   * The string representation with the query component percent-decoded
   * Laravel: Uri::decode()
   */
  decode(): string {
    const raw = this.components.query ?? '';

    if (raw === '' || Object.keys(this.query().toArray()).length === 0) {
      return this.value();
    }

    return this.value().split(raw).join(urlDecode(raw));
  }

  /**
   * Get the string representation of the URI
   * Laravel: Uri::value()
   */
  value(): string {
    return composeUri(this.components);
  }

  toString(): string {
    return this.value();
  }

  /**
   * Determine if the URI is currently an empty string
   * Laravel: Uri::isEmpty()
   */
  isEmpty(): boolean {
    return this.value().trim() === '';
  }

  /**
   * Determine if the URI is not an empty string
   * Laravel: Uri::isNotEmpty()
   */
  isNotEmpty(): boolean {
    return !this.isEmpty();
  }

  /**
   * The raw query component, exactly as carried (no "?" prefix)
   */
  rawQuery(): string {
    return this.components.query ?? '';
  }

  /**
   * Serialize as a bare URL string inside JSON
   * Laravel: Uri::jsonSerialize()
   */
  toJSON(): string {
    return this.value();
  }

  jsonSerialize(): string {
    return this.value();
  }

  /**
   * Clone the components into a new immutable Uri
   */
  private rebuild(patch: Partial<UriComponents>): Uri {
    return Uri.fromComponents({ ...this.components, ...patch });
  }

  declare when: ConditionableInstance['when'];
  declare unless: ConditionableInstance['unless'];
}

applyConditionable(Uri);
