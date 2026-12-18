import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../../src/cloudflare/sqlite-meta.ts';
import { sqliteFlush } from '../../../src/cloudflare/sqlite-store.ts';

function failingSql() {
  let failing = 0;
  return {
    fail(times) {
      failing = times;
    },
    exec(query) {
      const rows = query.startsWith('SELECT version') ? [{ version: 1 }] : [];
      return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 };
    },
    transaction(fn) {
      const out = fn();
      if (failing > 0) {
        failing--;
        throw new Error('SQLITE_IOERR: a transient failure the test asked for');
      }
      return out;
    },
  };
}

function timers(t) {
  const asked = [];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    asked.push({ fn, ms });
    return { unref() {} };
  });
  t.mock.method(globalThis, 'clearTimeout', () => {});
  return asked;
}

for (const [idleMs, flushAt, retries] of [
  [0, 0, [100, 200]],
  [5, 5, [10, 20]],
])
  test(`write-behind with idleMs ${idleMs} flushes after ${flushAt} ms and backs off ${retries.join(', ')} ms after two failed flushes`, async (t) => {
    const asked = timers(t);
    const sql = failingSql();
    const meta = sqliteMeta(sql, { writeBehind: { idleMs, maxMs: 1000 } });
    await meta.update('/a', () => ({ path: '/a', mode: 0o600 }));
    assert.deepEqual(
      asked.map(({ ms }) => ms),
      [flushAt]
    );
    sql.fail(2);
    assert.throws(() => sqliteFlush(sql), /SQLITE_IOERR/);
    t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
    asked.at(-1).fn();
    assert.deepEqual(
      asked.slice(1).map(({ ms }) => ms),
      retries
    );
    asked.at(-1).fn();
    assert.equal(sqliteFlush(sql).pending, false);
  });
