import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DYLINK_COUNT,
  ENOSYS,
  IMPORT_COUNT,
  INHERITED_NAME,
  LIMIT_MS,
  MESSAGE,
  PROTOTYPE_NAMES,
  REC_GROUP,
  REFUSED,
  UNPOLLUTED,
} from './hostile-counts.mjs';

const CHILD = fileURLToPath(new URL('./hostile-counts-child.mjs', import.meta.url));
const DEADLINE_MS = 30_000;

async function launched({ command, dir, manifest, wasm }) {
  const encoded = Buffer.from(wasm).toString('base64');
  const child = spawn(process.execPath, [CHILD, dir, command, manifest, encoded], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.on('data', (data) => {
    out += data;
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), DEADLINE_MS);
  await once(child, 'close');
  clearTimeout(timer);
  assert.ok(out, `the kernel gave no answer within ${DEADLINE_MS} ms`);
  return JSON.parse(out);
}

test('the Node launcher refuses a module whose import count is 2^32-1 within a second (#2198)', async () => {
  const outcome = await launched(IMPORT_COUNT);
  assert.match(outcome.error ?? outcome.stderr, REFUSED, JSON.stringify(outcome));
  assert.ok(outcome.ms < LIMIT_MS, `the launcher took ${Math.round(outcome.ms)} ms`);
});

test('on Node a program whose dylink.0 claims 2^32-1 needed libraries ignores it and runs within a second (#2198)', async () => {
  const outcome = await launched(DYLINK_COUNT);
  assert.deepEqual(
    { status: outcome.status, stdout: outcome.stdout, stderr: outcome.stderr },
    { status: 0, stdout: MESSAGE, stderr: '' },
    JSON.stringify(outcome)
  );
  assert.ok(outcome.ms < LIMIT_MS, `the program took ${Math.round(outcome.ms)} ms`);
});

const shown = (outcome) => ({
  status: outcome.status,
  stdout: outcome.stdout,
  stderr: outcome.stderr,
  polluted: outcome.polluted,
});

test('on Node a program importing from __proto__ and constructor runs without writing onto Object.prototype or Object (#2198)', async () => {
  assert.deepEqual(shown(await launched(PROTOTYPE_NAMES)), {
    status: 0,
    stdout: UNPOLLUTED,
    stderr: '',
    polluted: [],
  });
});

test('on Node a foreign import whose type sits in a GC recursion group is refused for its two results, as outside one (#2198)', async () => {
  const outcome = await launched(REC_GROUP);
  assert.equal(outcome.status, 126, JSON.stringify(outcome));
  assert.match(outcome.stderr, /x\.pair/);
  assert.equal(outcome.stdout, '');
});

test('on Node a foreign import named toString gets the ENOSYS stub, not Object.prototype.toString (#2198)', async () => {
  const outcome = await launched(INHERITED_NAME);
  assert.deepEqual(
    { status: outcome.status, stderr: outcome.stderr },
    { status: ENOSYS, stderr: '' },
    JSON.stringify(outcome)
  );
});
