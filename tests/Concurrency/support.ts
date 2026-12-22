/**
 * Shared helpers for the Concurrency suites: a booted application with the
 * ConcurrencyServiceProvider registered, raw HTTP request/response stubs for
 * driving the kernel, and timing utilities.
 */

import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { ConcurrencyServiceProvider } from '@/Concurrency/ConcurrencyServiceProvider';
import { Application } from '@/Foundation/Application';
import { Config } from '@/Foundation/Config/Config';

/**
 * Absolute path of the fixtures directory (module tasks need real files).
 */
export const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));

/**
 * A booted application whose `concurrency` config is the given record.
 */
export async function concurrencyApp(concurrency: Record<string, any> = { default: 'sync' }): Promise<Application> {
  const app = new Application(process.cwd());

  app.instance('config', new Config({ concurrency }));
  app.register(ConcurrencyServiceProvider);

  await app.boot();

  return app;
}

/**
 * Raw-request stub the kernel accepts.
 */
export function createRawRequest(method: string, url: string): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = url;

  return req;
}

/**
 * A ServerResponse stand-in that records when the response was actually sent
 * (end() invoked), what was written, and the final status.
 */
export interface CapturedResponse {
  raw: ServerResponse;
  body: () => string;
  /** Timestamp (performance.now) of the res.end() call, null until sent */
  endedAt(): number | null;
  statusCode(): number;
}

export function captureResponse(): CapturedResponse {
  const raw = new ServerResponse(new IncomingMessage(new Socket()));
  const chunks: string[] = [];

  let ended: number | null = null;

  raw.end = ((data?: any) => {
    if (data !== undefined && data !== null) {
      chunks.push(String(data));
    }
    ended = performance.now();
  }) as any;

  return {
    raw,
    body: () => chunks.join(''),
    endedAt: () => ended,
    statusCode: () => raw.statusCode,
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
