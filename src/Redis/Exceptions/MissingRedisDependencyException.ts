/**
 * MissingRedisDependencyException
 *
 * Thrown when a Redis connection actually needs the optional `ioredis`
 * peer dependency and it is not installed. Resolution stays lazy, so an
 * application that never resolves a Redis driver never hits this error.
 */

import { RedisException } from './RedisException';

export class MissingRedisDependencyException extends RedisException {
  constructor(detail: string, options?: { cause?: unknown }) {
    super(
      `${detail} Install it with \`npm install ioredis\`, or provide the client through the ` +
        "'client' connection setting or a custom client factory.",
      options
    );
  }
}
