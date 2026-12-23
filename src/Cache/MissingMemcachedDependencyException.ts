/**
 * MissingMemcachedDependencyException
 *
 * Thrown when the memcached cache driver needs a live client and the
 * optional `memjs` peer dependency is not installed. Resolution stays lazy,
 * so an application that never touches a memcached store never hits it; one
 * that does gets a single actionable install message instead of a
 * module-resolution stack trace. Applications may also inject their own
 * client (`client`) or an alternative connector (`clientFactory`) through
 * the store config, which bypasses the package entirely.
 */

/** The optional package the memcached driver lazily loads */
export const MEMCACHED_PACKAGE = 'memjs';

export class MissingMemcachedDependencyException extends Error {
  constructor(detail?: string, options?: ErrorOptions) {
    super(
      `The memcached cache driver requires the optional '${MEMCACHED_PACKAGE}' package, which is not installed. ` +
        `Install it with \`npm install ${MEMCACHED_PACKAGE}\`, or inject a MemcachedClient through the store's ` +
        `'client' configuration option.` +
        (detail ? ` ${detail}` : ''),
      options
    );
    this.name = 'MissingMemcachedDependencyException';
  }
}
