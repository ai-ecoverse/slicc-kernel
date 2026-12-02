import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { ok } from './kernel.mjs';

export const py = (lines) =>
  `python3 -c "$(echo ${Buffer.from(['import fcntl, os', ...lines].join('\n')).toString('base64')} | base64 -d)"`;

const clock = (page, change) =>
  page.evaluate(async (c) => {
    const control = new BroadcastChannel('notice-caches-clock');
    const id = Math.random();
    const done = new Promise((resolve) => {
      control.onmessage = ({ data }) => data.done === id && resolve();
    });
    control.postMessage({ ...c, id });
    await done;
    control.close();
  }, change);

export const freeze = (page) => clock(page, { freeze: true });
export const advance = (page, ms) => clock(page, { advance: ms });

export async function pair(page) {
  await page.evaluate(async () => {
    await window.secondKernel({ worker: new URL('/notice/frozen-worker.js', location.href) }, 'a');
    await window.secondKernel({ worker: new URL('/notice/deaf-worker.js', location.href) }, 'b');
  });
  const sh = (name) => (script) =>
    page.evaluate((n, s) => window[n].run(['bash', '-c', s], { cwd: '/' }), name, script);
  assert.deepEqual(await sh('a')('cat /proc/sys/kernel/slicc_shared_root'), ok('1\n'));
  return { mine: sh('a'), other: sh('b') };
}

export async function waiting(page, lines) {
  await page.evaluate(
    async (s) => {
      const decoder = new TextDecoder();
      window.held = { out: '' };
      const term = await window.a.openTerminal(['python3', '-c', s], {
        cwd: '/',
        onData: (bytes) => {
          window.held.out += decoder.decode(bytes, { stream: true });
        },
      });
      window.held.term = term;
      window.held.ended = term.ended;
    },
    ['import os, sys', ...lines].join('\n')
  );
  for (let i = 0; ; i++) {
    const out = await page.evaluate(() => window.held.out);
    if (out.includes('primed')) break;
    if (i === 1200) throw new Error(`python never looked the name up: ${JSON.stringify(out)}`);
    await sleep(50);
  }
  return async () => {
    await page.evaluate(() => window.held.term.write('go\r'));
    const { status } = await page.evaluate(() => window.held.ended);
    return { status, out: await page.evaluate(() => window.held.out) };
  };
}
