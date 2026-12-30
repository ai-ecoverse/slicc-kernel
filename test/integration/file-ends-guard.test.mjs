import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';

const DIR = import.meta.dirname;
const GUARD = join(DIR, 'file-ends-guard.cjs');
const { NODE_TEST_CONTEXT: _, NODE_OPTIONS: __, ...env } = process.env;

async function run(files, limit) {
  const paths = files.map((name) => join(DIR, `fixtures/file-ends/${name}.test.mjs`));
  const args = ['--test', `--require=${GUARD}`, '--test-reporter=spec', ...paths];
  const child = spawn(process.execPath, args, {
    env: { ...env, SLICC_TEST_STAYS_MS: String(limit) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  return { out: await text(child.stdout), status: await closed };
}

test('a test file whose process stays after its last row fails by name, with what it has open, and the files after it are printed', async () => {
  const { out, status } = await run(['stays', 'late'], 2000);
  assert.equal(status, 1, out);
  assert.match(out, /✔ the last row of a file that stays/);
  assert.match(out, /✔ the last row of a file that ends late/);
  assert.match(
    out,
    /fixtures\/file-ends\/stays\.test\.mjs: its last row ended 2 s ago, but its process is still there\. What it has open: .*\d+ Timeout.*node\S* \(pid \d+\)/
  );
  assert.match(out, /No worker is left\./);
  assert.match(out, /✖ \S*fixtures\/file-ends\/stays\.test\.mjs/);
  assert.doesNotMatch(out, /late\.test\.mjs: its last row/);
});

test('a test file whose worker stays is told what that worker does', async () => {
  const { out, status } = await run(['works'], 2000);
  assert.equal(status, 1, out);
  assert.match(
    out,
    /works\.test\.mjs: its last row ended 2 s ago, .*What it has open: .*1 MessagePort/
  );
  assert.match(
    out,
    /Workers left: 1\. The process uses \d+\.\d cores\.\s+worker 1: at spins \(\[worker eval\]/
  );
});

test('npm test runs every test file with this guard', async () => {
  const { scripts } = JSON.parse(await readFile(join(DIR, '../../package.json'), 'utf8'));
  assert.ok(scripts.test.includes(' --require=./test/integration/file-ends-guard.cjs '));
});

test('a test file that is only slow, or that ends late by itself, passes', async () => {
  const { out, status } = await run(['slow', 'late'], 2500);
  assert.equal(status, 0, out);
  assert.doesNotMatch(out, /its last row ended/);
});
