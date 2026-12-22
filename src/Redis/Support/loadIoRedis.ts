/**
 * ioredis module loader
 *
 * ioredis is an optional peer dependency, so the module name is kept in a
 * variable: bundlers never treat it as a static dependency, and nothing is
 * resolved (or type-checked) until a real Redis client is requested.
 */

import type { RedisCommandClient } from '@/Redis/Contracts/RedisConnection';
import { MissingRedisDependencyException } from '@/Redis/Exceptions/MissingRedisDependencyException';

export interface IoRedisModule {
  Redis: new (...args: any[]) => RedisCommandClient;
  Cluster: new (...args: any[]) => RedisCommandClient;
}

export async function loadIoRedis(): Promise<IoRedisModule> {
  const moduleName = 'ioredis';

  try {
    return (await import(moduleName)) as IoRedisModule;
  } catch (error) {
    throw new MissingRedisDependencyException("The Redis connection requires the optional 'ioredis' package.", {
      cause: error,
    });
  }
}
