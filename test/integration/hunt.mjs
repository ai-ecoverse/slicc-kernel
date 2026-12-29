import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const MINUTES = Number(process.env.HUNT_MINUTES ?? 18);
const harness = join(process.cwd(), 'node_modules/@ai-ecoverse/slicc-shared-web/harness');

function once(dir, { pick, cpus }) {
  const { NODE_OPTIONS: _options, NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const args = [
    '--test',
    '--test-timeout=180000',
    '--test-reporter=tap',
    '--require=./test/integration/staging-env-guard.cjs',
    '--require=./test/integration/hunt-look.cjs',
    'test/integration/users-remove.test.mjs',
  ];
  const requires = ['file-time.cjs', ...(pick ? ['pick.cjs'] : [])];
  const pinned = cpus && existsSync('/usr/bin/taskset') ? ['taskset', '-c', cpus] : [];
  const [command, ...rest] = [...pinned, process.execPath, ...args];
  const child = spawn(command, rest, {
    env: {
      ...env,
      NODE_OPTIONS: requires.map((file) => `--require ${join(harness, file)}`).join(' '),
      SLICC_TEST_TIMES: join(dir, 'times'),
      ...(pick ? { SLICC_TEST_PICK: join(dir, 'pick.json') } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let told = '';
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (text) => {
      told += text;
    });
  const late = setTimeout(() => child.kill('SIGKILL'), 400_000);
  return new Promise((resolve) => {
    child.on('close', (code, signal) => {
      clearTimeout(late);
      resolve({ end: String(signal ?? code), told });
    });
  });
}

export function hunt(name, { side = 2, load = 0, ...how } = {}) {
  test(name, { timeout: (MINUTES + 8) * 60_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'hunt-'));
    writeFileSync(
      join(dir, 'pick.json'),
      JSON.stringify({ skip: { 'test/integration/none.test.mjs': ['x'] }, window: 30, sha: 'x' })
    );
    const burn = 'const e = Date.now() + 3e6; while (Date.now() < e);';
    const burners = Array.from({ length: Math.round(load * availableParallelism()) }, () =>
      spawn(process.execPath, ['-e', burn], { stdio: 'ignore' })
    );
    const until = performance.now() + MINUTES * 60_000;
    const ends = {};
    let shown = 0;
    const run = async () => {
      while (performance.now() < until) {
        const { end, told } = await once(dir, how);
        ends[end] = (ends[end] ?? 0) + 1;
        if ((end !== '0' || told.includes('HUNT')) && shown++ < 6)
          t.diagnostic(`HUNT ${name}: ended with ${end}\n${told}`);
      }
    };
    await Promise.all(Array.from({ length: side }, run));
    for (const burner of burners) burner.kill('SIGKILL');
    t.diagnostic(`HUNT ${name}, ${availableParallelism()} CPUs: ${JSON.stringify(ends)}`);
  });
}
