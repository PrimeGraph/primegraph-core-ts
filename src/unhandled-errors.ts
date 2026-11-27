/**
 * The one point every generated package hands an error nobody received.
 *
 * It lives in the core so a graph has one channel however many packages it
 * spans, and its state lives on the realm's global so a second copy of the core
 * cannot split it either. It only keeps records, prints them and notifies the
 * listeners (by default it keeps one and prints); what happens next is the
 * graph's business. Nothing happens at load time: the state is created on first
 * use, and the channel receives only what PrimeGraph code reports to it.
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

/**
 * How the channel treats a report: `keep` is how many records it holds (a
 * positive whole number, or `'all'`), `print` whether it writes the line. A
 * setting left out stays as it is.
 */
export interface UnhandledErrorSettings {
  readonly keep?: number | 'all';
  readonly print?: boolean;
}

const PREFIX = '[primegraph]';

/**
 * The state of the channel, held on `globalThis` so every copy of the core a
 * realm loads (an npm nesting, a version skew, a bundler duplicate) reports to
 * the same channel.
 */
interface ChannelState {
  // Oldest first.
  records: UnhandledError[];
  keep: number | 'all';
  print: boolean;
  // Keyed by a fresh token per subscription, so the same listener subscribed
  // twice is two subscriptions and each handle removes only its own.
  readonly listeners: Map<number, UnhandledErrorListener>;
  nextToken: number;
}

// Every copy of the core in a realm shares this object, so its shape and the
// record's are a compatibility contract that changes only with the key's version.
const STATE_KEY = Symbol.for('primegraph.unhandledErrors.v1');

function state(): ChannelState {
  const holder = globalThis as unknown as Record<symbol, ChannelState | undefined>;
  const existing = holder[STATE_KEY];
  if (existing !== undefined) {
    return existing;
  }
  const created: ChannelState = {
    records: [],
    keep: 1,
    print: true,
    listeners: new Map(),
    nextToken: 0,
  };
  holder[STATE_KEY] = created;
  return created;
}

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
  for (const listener of [...state().listeners.values()]) {
    try {
      listener(record);
    } catch (failure) {
      console.error(`${PREFIX} unhandled error listener failed: ${String(failure)}`);
    }
  }
}

function trim(shared: ChannelState): void {
  if (shared.keep !== 'all' && shared.records.length > shared.keep) {
    shared.records = shared.records.slice(shared.records.length - shared.keep);
  }
}

function report(error: unknown, place: string, step: string): void {
  const record: UnhandledError = { error: arrivedView(error), place, step, time: new Date() };
  const shared = state();
  shared.records.push(record);
  trim(shared);
  if (shared.print) {
    console.error(
      `${PREFIX} unhandled ${record.error.code} at ${place} (${step}): ${payloadJson(record.error.payload)}`,
    );
  }
  notify(record);
}

function last(): UnhandledError | null {
  const kept = state().records;
  return kept.length === 0 ? null : kept[kept.length - 1];
}

function records(): readonly UnhandledError[] {
  return Object.freeze([...state().records]);
}

function configure(settings: UnhandledErrorSettings): void {
  const { keep, print } = settings;
  if (keep !== undefined && keep !== 'all' && !(Number.isInteger(keep) && keep > 0)) {
    throw new RangeError(`keep must be a positive whole number or 'all', got ${String(keep)}`);
  }
  const shared = state();
  if (keep !== undefined) {
    shared.keep = keep;
    trim(shared);
  }
  if (print !== undefined) {
    shared.print = print;
  }
}

function subscribe(listener: UnhandledErrorListener): () => void {
  const shared = state();
  const token = shared.nextToken;
  shared.nextToken += 1;
  shared.listeners.set(token, listener);
  return () => {
    shared.listeners.delete(token);
  };
}

function clear(): void {
  state().records = [];
}

export const unhandledErrors: {
  readonly report: (error: unknown, place: string, step: string) => void;
  readonly last: () => UnhandledError | null;
  readonly records: () => readonly UnhandledError[];
  readonly configure: (settings: UnhandledErrorSettings) => void;
  readonly subscribe: (listener: UnhandledErrorListener) => () => void;
  readonly clear: () => void;
} = Object.freeze({ report, last, records, configure, subscribe, clear });
