import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { test } from 'node:test';

const MINUTES = Number(process.env.HUNT_MINUTES ?? 18);

function once(options) {
  const { NODE_OPTIONS: _options, NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const file = 'test/integration/users-remove.test.mjs';
  const track = './test/integration/hunt-track.cjs';
  const args = [`--require=${track}`, '--test-reporter=tap', ...options, file];
  const child = spawn(process.execPath, args, {
    env: { ...env, HUNT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let told = '';
  child.stderr.setEncoding('utf8').on('data', (text) => {
    told += text;
  });
  child.stdout.setEncoding('utf8').on('data', (text) => {
    for (const line of text.split('\n')) if (line.startsWith('not ok')) told += `${line}\n`;
  });
  const late = setTimeout(() => child.kill('SIGKILL'), 300_000);
  return new Promise((resolve) => {
    child.on('close', (code, signal) => {
      clearTimeout(late);
      resolve({ code, signal, told });
    });
  });
}

export function hunt(name, { side = 2, options = [] } = {}) {
  test(name, { timeout: (MINUTES + 8) * 60_000 }, async () => {
    const until = performance.now() + MINUTES * 60_000;
    const ends = {};
    const run = async () => {
      while (performance.now() < until) {
        const { code, signal, told } = await once(options);
        const end = String(signal ?? code);
        ends[end] = (ends[end] ?? 0) + 1;
        if (end !== '0') writeSync(2, `HUNT ${name}: ended with ${end}\n${told}\n`);
      }
    };
    await Promise.all(Array.from({ length: side }, run));
    writeSync(2, `HUNT ${name}: ${JSON.stringify(ends)}\n`);
  });
}
