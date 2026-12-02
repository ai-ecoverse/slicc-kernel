import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { COMMAND, countWasm, DIR, LIMIT_MS, PACKAGE, REFUSED } from './import-count.mjs';

const NODE = new URL('../../dist/node.js', import.meta.url).href;
const DEADLINE_MS = 30_000;
const CHILD = `
const [node, dir, command, manifest, wasm] = process.argv.slice(1);
const { createNodeKernel } = await import(node);
const kernel = await createNodeKernel({});
await kernel.writeFile(dir + '/package.json', manifest);
await kernel.writeFile(dir + '/count.wasm', Buffer.from(wasm, 'base64'));
const started = performance.now();
const outcome = await kernel.run([command]).then(
  (r) => ({ status: r.status, stderr: r.stderr }),
  (err) => ({ error: String(err) })
);
console.log(JSON.stringify({ ...outcome, ms: performance.now() - started }));
await kernel.terminate();
process.exit(0);
`;

async function launched() {
  const wasm = Buffer.from(countWasm()).toString('base64');
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', CHILD, NODE, DIR, COMMAND, PACKAGE, wasm],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  let out = '';
  child.stdout.on('data', (data) => {
    out += data;
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), DEADLINE_MS);
  await once(child, 'close');
  clearTimeout(timer);
  assert.ok(out, `the launcher gave no answer within ${DEADLINE_MS} ms`);
  return JSON.parse(out);
}

test('the Node launcher refuses a module whose import count is 2^32-1 within a second (#2198)', async () => {
  const outcome = await launched();
  assert.match(outcome.error ?? outcome.stderr, REFUSED, JSON.stringify(outcome));
  assert.ok(outcome.ms < LIMIT_MS, `the launcher took ${Math.round(outcome.ms)} ms`);
});
