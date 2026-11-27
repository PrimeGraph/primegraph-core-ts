/**
 * The one point every generated package hands an error nobody received.
 *
 * It lives in the core because the core is the one module a graph loads once:
 * a channel declared per package would split a graph's unhandled errors across
 * as many channels as it has packages. It only stores the last record, prints
 * it and notifies the listeners; what happens next is the graph's business.
 * Nothing is installed at load time — the channel receives only what PrimeGraph
 * code reports to it.
 */

import { defaultErrorMessage, dslErrorView, transportErrorCode } from './dsl-error.js';
import type { DslErrorView } from './dsl-error.js';

export interface UnhandledError {
  readonly error: DslErrorView<unknown>;
  /** The graph element the error escaped from. */
  readonly place: string;
  /** The step of that element that was running. */
  readonly step: string;
  readonly time: Date;
}

export type UnhandledErrorListener = (record: UnhandledError) => void;

const PREFIX = '[primegraph]';

let lastRecord: UnhandledError | null = null;
// A Map keyed by a fresh token per subscription, so the same listener
// subscribed twice is two subscriptions and each handle removes only its own.
const listeners = new Map<symbol, UnhandledErrorListener>();

// A DSL raise keeps its own code and payload; anything else contributes the
// standard error object of the code it maps to, the same object it would
// contribute to a catch.
function arrivedView(error: unknown): DslErrorView<unknown> {
  const raised = dslErrorView(error);
  if (raised !== null) {
    return raised;
  }
  const code = transportErrorCode(error) ?? 'INTERNAL_ERROR';
  return { code, payload: { code, message: defaultErrorMessage(code) } };
}

function payloadJson(payload: unknown): string {
  try {
    return JSON.stringify(payload) ?? 'null';
  } catch {
    return 'null';
  }
}

// A listener failure is printed rather than reported, so a listener that keeps
// failing cannot feed the channel its own failures.
function notify(record: UnhandledError): void {
  for (const listener of [...listeners.values()]) {
    try {
      listener(record);
    } catch (failure) {
      console.error(`${PREFIX} unhandled error listener failed: ${String(failure)}`);
    }
  }
}

function report(error: unknown, place: string, step: string): void {
  const record: UnhandledError = { error: arrivedView(error), place, step, time: new Date() };
  lastRecord = record;
  console.error(
    `${PREFIX} unhandled ${record.error.code} at ${place} (${step}): ${payloadJson(record.error.payload)}`,
  );
  notify(record);
}

function last(): UnhandledError | null {
  return lastRecord;
}

function subscribe(listener: UnhandledErrorListener): () => void {
  const token = Symbol('unhandled-error-listener');
  listeners.set(token, listener);
  return () => {
    listeners.delete(token);
  };
}

function clear(): void {
  lastRecord = null;
}

export const unhandledErrors: {
  readonly report: (error: unknown, place: string, step: string) => void;
  readonly last: () => UnhandledError | null;
  readonly subscribe: (listener: UnhandledErrorListener) => () => void;
  readonly clear: () => void;
} = Object.freeze({ report, last, subscribe, clear });
