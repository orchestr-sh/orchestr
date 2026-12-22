/**
 * Lost-connection detection for Redis errors
 *
 * Mirrors Laravel's Illuminate\Redis\DetectsLostConnections trait, extended
 * with the phrasing ioredis uses ("Connection is closed.", Node socket
 * error codes). Cache and queue callers use these helpers to classify an
 * error consistently: connection-lost failures are retryable, everything
 * else is a real command error.
 */

/**
 * Error message fragments that indicate the connection to the Redis server
 * dropped rather than the command itself failing.
 */
const LOST_CONNECTION_MARKERS = [
  'went away',
  'socket',
  'error while reading',
  'read error on connection',
  'connection lost',
  'connection closed',
  'connection is closed',
  'connection reset by peer',
  'server closed the connection',
  'broken pipe',
  'socket hang up',
  'client is closed',
  "can't communicate with any node in the cluster",
  'error processing response from redis node',
  "readonly you can't write against a read only replica",
  'clusterdown',
];

/**
 * Node socket-level error codes thrown while talking to Redis that mean
 * the transport (not the command) failed.
 */
const LOST_CONNECTION_CODES = ['ECONNRESET', 'ECONNREFUSED', 'ENOTCONN', 'EPIPE', 'EHOSTUNREACH', 'ESHUTDOWN'];

/**
 * Commands that are safe to run twice after reconnecting, because a
 * replayed duplicate cannot corrupt state. Mirrors the RETRYABLE_COMMANDS
 * list of Laravel's Illuminate\Redis\Connections\Connection.
 */
export const REDIS_RETRYABLE_COMMANDS = [
  'bitcount',
  'bitpos',
  'dbsize',
  'del',
  'dump',
  'exists',
  'geodist',
  'geohash',
  'geopos',
  'geosearch',
  'get',
  'getbit',
  'getrange',
  'hexists',
  'hget',
  'hgetall',
  'hkeys',
  'hlen',
  'hmget',
  'hmset',
  'hstrlen',
  'hvals',
  'keys',
  'lindex',
  'llen',
  'lpos',
  'lrange',
  'mget',
  'mset',
  'ping',
  'pttl',
  'randomkey',
  'scard',
  'sdiff',
  'sinter',
  'sismember',
  'smembers',
  'smismember',
  'srandmember',
  'strlen',
  'sunion',
  'time',
  'ttl',
  'type',
  'xinfo',
  'xlen',
  'xpending',
  'xrange',
  'xrevrange',
  'zcard',
  'zcount',
  'zlexcount',
  'zmscore',
  'zrange',
  'zrank',
  'zrevrank',
  'zscore',
];

/**
 * Determine whether an error was caused by a lost connection to the Redis
 * server (and therefore whether callers may safely retry).
 *
 * Laravel: DetectsLostConnections::causedByLostConnection()
 */
export function causedByLostConnection(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;

  if (typeof code === 'string' && LOST_CONNECTION_CODES.includes(code)) {
    return true;
  }

  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';

  if (message === '') {
    return false;
  }

  const haystack = message.toLowerCase();

  return LOST_CONNECTION_MARKERS.some((marker) => haystack.includes(marker));
}

/**
 * Whether replaying a command against a freshly built connection can only
 * help: the Laravel retry rules, with plain SET treated as an idempotent
 * write and SET-with-expiry left out because its TTL resets on replay.
 *
 * Laravel: Connection::isRetryable()
 */
export function isRetryableRedisCommand(command: string, parameters: any[] = []): boolean {
  const name = command.toLowerCase();

  if (name === 'set') {
    return parameters.length <= 2;
  }

  return REDIS_RETRYABLE_COMMANDS.includes(name);
}
