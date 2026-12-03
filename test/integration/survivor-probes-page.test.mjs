import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { kernelIn, peerTab, sh, tree, whole, wholeAs } from './rename-tabs.mjs';
import {
  cutSay,
  cutSeen,
  cuts,
  cutWorker,
  killed,
  listen,
  matchesHistory,
  probeCount,
  probed,
  probeWorker,
} from './survivor-probes.mjs';
import { survivorView } from './survivor-view.mjs';

const chrome = await launch();
after(() => chrome.close());

const BIG = 400;
const dir = '/root/sp';

async function scene(t, { cut, hold }) {
  const key = crypto.randomUUID();
  const { page } = await booted(chrome, t, {
    users: 'enforce',
    worker: hold ? cutWorker('survivor', key, dir) : probeWorker('survivor', key, dir),
  });
  await listen(page, key);
  await cuts(page, key);
  await installPackage(page, 'wasm-coreutils');
  const mover = await peerTab(page, { name: 'k', worker: cutWorker('mover', key, dir, cut) });
  const third = await page.tab();
  await third.goto('/');
  await third.until(() => typeof window.boot === 'function');
  assert.deepEqual(await sh(page, tree(dir, BIG)), ok('made\n'));
  const from = await probeCount(page);
  await mover.evaluate((d) => {
    window.mv = window.k.run(['mv', `${d}/a`, `${d}/b`], { cwd: '/' }).catch(() => null);
  }, dir);
  const cutAt = await cutSeen(page, 'mover');
  assert.ok(cutAt, `the mover never reached its child move ${cut}`);
  return { key, page, mover, third, from, cutAt };
}

for (const cut of [1, 100, 400]) {
  test(`after the mover dies just after native child move ${cut} of ${BIG}, the survivor's shell records what each existence probe saw while a peer boots (#2430)`, {
    timeout: 600_000,
  }, async (t) => {
    const { key, page, mover, third, from, cutAt } = await scene(t, { cut });
    const at = await killed(mover);
    const booting = kernelIn(third, { name: 'newcomer', worker: probeWorker('peer', key, dir) });
    const survivor = await sh(page, whole(dir));
    const physical = await survivorView(page, dir, BIG).catch((e) => ({
      inspectionError: e.message,
    }));
    const bootError = await booting.then(
      () => null,
      (e) => e.message
    );
    const meanwhile = bootError ? null : await sh(third, whole(dir), 'newcomer');
    const finished = await survivorView(page, dir, BIG).catch((e) => ({
      inspectionError: e.message,
    }));
    const probes = await probed(page, from, {
      dir,
      at,
      name: `cut-${cut}`,
      roles: ['survivor', 'peer'],
      wait: 2000,
      lines: 160,
    });
    const history = matchesHistory(survivor, physical, BIG);
    t.diagnostic(
      JSON.stringify({
        cut,
        cutAt,
        survivor,
        history,
        physical,
        bootError,
        meanwhile,
        finished,
        probes,
      })
    );
    assert.ok(wholeAs(BIG)(survivor.stdout), JSON.stringify({ cut, survivor, history, probes }));
  });
}

test(`with the survivor's replay held before its next native move, the survivor's shell records what each existence probe saw (#2430)`, {
  timeout: 600_000,
}, async (t) => {
  const { page, mover, from, cutAt } = await scene(t, { cut: 1, hold: true });
  await cutSay(page, 'arm');
  assert.ok(await cutSeen(page, 'armed'), 'the survivor never armed its hold');
  const at = await killed(mover);
  const next = await cutSeen(page, 'survivor');
  assert.ok(next, 'the survivor never reached its next replay move');
  await page.evaluate((s) => {
    window.heldShell = { done: false };
    window.heldShell.result = window.kernel
      .run(['bash', '-c', s], { cwd: '/' })
      .then(
        (r) => r,
        (e) => ({ error: e.message })
      )
      .finally(() => {
        window.heldShell.done = true;
      });
    return true;
  }, whole(dir));
  let settled = false;
  for (let waited = 0; waited < 3000 && !settled; waited += 50) {
    await sleep(50);
    settled = await page.evaluate(() => window.heldShell.done);
  }
  const during = await probed(page, from, { dir, at, name: 'held-during' });
  await cutSay(page, 'release');
  const survivor = await page.evaluate(() =>
    Promise.race([
      window.heldShell.result,
      new Promise((done) => setTimeout(() => done({ timedOut: true }), 60000)),
    ])
  );
  const physical = await survivorView(page, dir, BIG).catch((e) => ({
    inspectionError: e.message,
  }));
  const probes = await probed(page, from, {
    dir,
    at,
    name: 'held',
    wait: 2000,
    lines: 160,
  });
  const history = matchesHistory(survivor, physical, BIG);
  t.diagnostic(
    JSON.stringify({
      cutAt,
      next,
      settledWhileHeld: settled,
      during: during.shells,
      survivor,
      history,
      physical,
      probes,
    })
  );
  assert.ok(wholeAs(BIG)(survivor.stdout), JSON.stringify({ survivor, history, probes }));
});
