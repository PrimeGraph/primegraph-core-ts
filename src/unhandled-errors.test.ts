import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { DslError } from './dsl-error.js';
import { unhandledErrors } from './unhandled-errors.js';
import type { UnhandledError } from './unhandled-errors.js';

type ChannelModule = typeof import('./unhandled-errors.js');

const STATE_KEY = Symbol.for('primegraph.unhandledErrors.v1');

/** A second, separately evaluated copy of the module, as a nested npm copy of the core would be. */
function freshCopy(): ChannelModule {
  const resolved = require.resolve('./unhandled-errors.js');
  const cached = require.cache[resolved];
  delete require.cache[resolved];
  try {
    return require(resolved) as ChannelModule;
  } finally {
    if (cached !== undefined) {
      require.cache[resolved] = cached;
    }
  }
}

/** Runs `fn` with `console.error` captured, and returns every line it printed. */
function withCapturedLog<T>(fn: () => T): { result: T; lines: string[] } {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]): void => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    return { result: fn(), lines };
  } finally {
    console.error = original;
  }
}

function quietly(fn: () => void): void {
  withCapturedLog(fn);
}

const unsubscribers: Array<() => void> = [];

function subscribe(listener: (record: UnhandledError) => void): () => void {
  const unsubscribe = unhandledErrors.subscribe(listener);
  unsubscribers.push(unsubscribe);
  return unsubscribe;
}

afterEach(() => {
  for (const unsubscribe of unsubscribers.splice(0)) {
    unsubscribe();
  }
  unhandledErrors.configure({ keep: 1, print: true });
  unhandledErrors.clear();
});

describe('unhandledErrors', () => {
  it('holds nothing until something is reported', () => {
    assert.equal(unhandledErrors.last(), null);
  });

  it('records a DSL error with its code, payload, place, step and time', () => {
    const before = Date.now();
    quietly(() =>
      unhandledErrors.report(new DslError('not-found', { sku: 'A-1' }), 'Checkout', 'fetchCart'),
    );
    const after = Date.now();

    const record = unhandledErrors.last();
    assert.ok(record !== null);
    assert.deepEqual(record.error, { code: 'not-found', payload: { sku: 'A-1' } });
    assert.equal(record.place, 'Checkout');
    assert.equal(record.step, 'fetchCart');
    assert.ok(record.time instanceof Date);
    assert.ok(record.time.getTime() >= before && record.time.getTime() <= after);
  });

  it('records a foreign error as the standard error object of the code it maps to', () => {
    quietly(() => unhandledErrors.report(new Error('socket hang up'), 'Cart', 'load'));

    assert.deepEqual(unhandledErrors.last()?.error, {
      code: 'INTERNAL_ERROR',
      payload: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });

  it('names a transport failure in the DSL code space', () => {
    quietly(() => unhandledErrors.report({ code: 'auth/user-not-found' }, 'Login', 'signIn'));

    assert.deepEqual(unhandledErrors.last()?.error, {
      code: 'not-found',
      payload: { code: 'not-found', message: 'Resource not found' },
    });
  });

  it('prints one line of the fixed shape to the standard error output', () => {
    const { lines } = withCapturedLog(() =>
      unhandledErrors.report(new DslError('not-found', { sku: 'A-1' }), 'Checkout', 'fetchCart'),
    );

    assert.deepEqual(lines, [
      '[primegraph] unhandled not-found at Checkout (fetchCart): {"sku":"A-1"}',
    ]);
  });

  it('prints null for a payload JSON cannot render', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;

    const { lines } = withCapturedLog(() =>
      unhandledErrors.report(new DslError('aborted', cyclic), 'Cart', 'save'),
    );

    assert.deepEqual(lines, ['[primegraph] unhandled aborted at Cart (save): null']);
  });

  it('keeps only the last report', () => {
    quietly(() => {
      unhandledErrors.report(new DslError('aborted', 'first'), 'A', 'one');
      unhandledErrors.report(new DslError('cancelled', 'second'), 'B', 'two');
    });

    assert.equal(unhandledErrors.last()?.error.code, 'cancelled');
    assert.equal(unhandledErrors.last()?.place, 'B');
  });

  it('drops the last report on clear', () => {
    quietly(() => unhandledErrors.report(new DslError('aborted', 'x'), 'A', 'one'));

    unhandledErrors.clear();

    assert.equal(unhandledErrors.last(), null);
  });

  it('notifies a listener synchronously, after the report is recorded', () => {
    const seen: Array<{ record: UnhandledError; last: UnhandledError | null }> = [];
    subscribe((record) => seen.push({ record, last: unhandledErrors.last() }));

    quietly(() => unhandledErrors.report(new DslError('aborted', 'x'), 'A', 'one'));

    assert.equal(seen.length, 1);
    assert.equal(seen[0].record.error.code, 'aborted');
    assert.equal(seen[0].last, seen[0].record);
  });

  it('stops notifying after unsubscribe, and a second unsubscribe is harmless', () => {
    let calls = 0;
    const unsubscribe = subscribe(() => {
      calls += 1;
    });

    quietly(() => unhandledErrors.report(new DslError('aborted', 'x'), 'A', 'one'));
    unsubscribe();
    unsubscribe();
    quietly(() => unhandledErrors.report(new DslError('aborted', 'y'), 'A', 'two'));

    assert.equal(calls, 1);
  });

  it('treats each subscription of the same listener on its own', () => {
    let calls = 0;
    const listener = (): void => {
      calls += 1;
    };
    const first = subscribe(listener);
    subscribe(listener);

    first();
    quietly(() => unhandledErrors.report(new DslError('aborted', 'x'), 'A', 'one'));

    assert.equal(calls, 1);
  });

  it('isolates a throwing listener: report returns, the others run, the failure is printed', () => {
    const order: string[] = [];
    subscribe(() => {
      order.push('first');
    });
    subscribe(() => {
      throw new Error('listener broke');
    });
    subscribe(() => {
      order.push('third');
    });

    const { lines } = withCapturedLog(() =>
      unhandledErrors.report(new DslError('aborted', 'x'), 'A', 'one'),
    );

    assert.deepEqual(order, ['first', 'third']);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], '[primegraph] unhandled aborted at A (one): "x"');
    assert.match(lines[1], /^\[primegraph\] unhandled error listener failed: .*listener broke/u);
    assert.equal(unhandledErrors.last()?.error.code, 'aborted');
  });

  it('lets a listener unsubscribe itself while it is being notified', () => {
    const order: string[] = [];
    const unsubscribe = subscribe(() => {
      order.push('self');
      unsubscribe();
    });
    subscribe(() => {
      order.push('other');
    });

    quietly(() => {
      unhandledErrors.report(new DslError('aborted', 'x'), 'A', 'one');
      unhandledErrors.report(new DslError('aborted', 'y'), 'A', 'two');
    });

    assert.deepEqual(order, ['self', 'other', 'other']);
  });

  it('creates its shared state on first use, not when the module loads', () => {
    const holder = globalThis as unknown as Record<symbol, unknown>;
    const saved = holder[STATE_KEY];
    delete holder[STATE_KEY];
    try {
      const copy = freshCopy();
      assert.equal(STATE_KEY in holder, false);

      copy.unhandledErrors.last();

      assert.equal(STATE_KEY in holder, true);
    } finally {
      holder[STATE_KEY] = saved;
    }
  });

  it('is one channel across separately loaded copies of the core', () => {
    const copy = freshCopy();
    assert.notEqual(copy.unhandledErrors, unhandledErrors);
    const seen: string[] = [];
    subscribe((record) => seen.push(`original:${record.place}`));
    unsubscribers.push(copy.unhandledErrors.subscribe((record) => seen.push(`copy:${record.place}`)));

    quietly(() => copy.unhandledErrors.report(new DslError('aborted', 'x'), 'Copy', 'one'));

    assert.equal(unhandledErrors.last()?.place, 'Copy');
    assert.deepEqual(seen, ['original:Copy', 'copy:Copy']);

    unhandledErrors.clear();

    assert.equal(copy.unhandledErrors.last(), null);
  });

  it('keeps one record and prints by default', () => {
    const { lines } = withCapturedLog(() => {
      unhandledErrors.report(new DslError('aborted', 'first'), 'A', 'one');
      unhandledErrors.report(new DslError('cancelled', 'second'), 'B', 'two');
    });

    assert.deepEqual(
      unhandledErrors.records().map((record) => record.step),
      ['two'],
    );
    assert.equal(lines.length, 2);
  });

  it('keeps the last N records oldest first under a limit', () => {
    unhandledErrors.configure({ keep: 2 });

    quietly(() => {
      for (const step of ['one', 'two', 'three']) {
        unhandledErrors.report(new DslError('aborted', step), 'A', step);
      }
    });

    assert.deepEqual(
      unhandledErrors.records().map((record) => record.step),
      ['two', 'three'],
    );
    assert.equal(unhandledErrors.last()?.step, 'three');
  });

  it('keeps every record under all, and clear drops them all', () => {
    unhandledErrors.configure({ keep: 'all' });

    quietly(() => {
      for (let index = 0; index < 5; index += 1) {
        unhandledErrors.report(new DslError('aborted', index), 'A', `s${index}`);
      }
    });

    assert.equal(unhandledErrors.records().length, 5);
    unhandledErrors.clear();
    assert.deepEqual(unhandledErrors.records(), []);
    assert.equal(unhandledErrors.last(), null);
  });

  it('trims the oldest records at once when the limit is lowered', () => {
    unhandledErrors.configure({ keep: 'all' });
    quietly(() => {
      for (const step of ['one', 'two', 'three']) {
        unhandledErrors.report(new DslError('aborted', step), 'A', step);
      }
    });

    unhandledErrors.configure({ keep: 1 });

    assert.deepEqual(
      unhandledErrors.records().map((record) => record.step),
      ['three'],
    );
  });

  it('hands out the kept records as an immutable copy', () => {
    quietly(() => unhandledErrors.report(new DslError('aborted', 'x'), 'A', 'one'));

    const kept = unhandledErrors.records();
    assert.ok(Object.isFrozen(kept));
    unhandledErrors.clear();
    assert.equal(kept.length, 1);
  });

  it('with print off writes nothing for a report but still records and notifies', () => {
    unhandledErrors.configure({ print: false });
    const seen: string[] = [];
    subscribe((record) => seen.push(record.step));

    const { lines } = withCapturedLog(() =>
      unhandledErrors.report(new DslError('aborted', 'x'), 'A', 'one'),
    );

    assert.deepEqual(lines, []);
    assert.equal(unhandledErrors.last()?.step, 'one');
    assert.deepEqual(seen, ['one']);
  });

  it('with print off still prints a failing listener', () => {
    unhandledErrors.configure({ print: false });
    subscribe(() => {
      throw new Error('listener broke');
    });

    const { lines } = withCapturedLog(() =>
      unhandledErrors.report(new DslError('aborted', 'x'), 'A', 'one'),
    );

    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[primegraph\] unhandled error listener failed: .*listener broke/u);
  });

  it('changes one setting without touching the other', () => {
    unhandledErrors.configure({ keep: 3 });
    unhandledErrors.configure({ print: false });
    unhandledErrors.configure({ keep: 2 });

    const { lines } = withCapturedLog(() => {
      for (const step of ['one', 'two', 'three']) {
        unhandledErrors.report(new DslError('aborted', step), 'A', step);
      }
    });

    assert.deepEqual(lines, []);
    assert.equal(unhandledErrors.records().length, 2);
  });

  it('rejects a limit that is not a positive whole number', () => {
    for (const keep of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => unhandledErrors.configure({ keep }), RangeError);
    }
    quietly(() => {
      unhandledErrors.report(new DslError('aborted', 'a'), 'A', 'one');
      unhandledErrors.report(new DslError('aborted', 'b'), 'A', 'two');
    });
    assert.equal(unhandledErrors.records().length, 1);
  });

  it('shares the strategy across separately loaded copies of the core', () => {
    const copy = freshCopy();

    copy.unhandledErrors.configure({ keep: 2, print: false });
    const { lines } = withCapturedLog(() => {
      for (const step of ['one', 'two', 'three']) {
        unhandledErrors.report(new DslError('aborted', step), 'A', step);
      }
    });

    assert.deepEqual(lines, []);
    assert.deepEqual(
      copy.unhandledErrors.records().map((record) => record.step),
      ['two', 'three'],
    );
  });
});
