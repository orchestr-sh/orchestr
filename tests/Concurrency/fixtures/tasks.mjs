/**
 * Module task fixtures for the Concurrency suites: plain .mjs files so the
 * child-process and worker-thread runtimes can import them without any
 * loader/transform support (mirroring how application code lives on disk for
 * module tasks).
 */

import { appendFileSync } from 'node:fs';

export function add({ a, b }) {
  return a + b;
}

export function greeting(name) {
  return `hello ${name}`;
}

export function writeMarker(path, text) {
  appendFileSync(path, `${text}\n`);

  return text;
}
