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
  predicates,
  probeCount,
  probed,
  probeEvents,
  probeWorker,
  shapes,
} from './survivor-probes.mjs';
import { survivorView } from './survivor-view.mjs';

const chrome = await launch();
after(() => chrome.close());

const BIG = 400;
const dir = '/root/sp';
const setups = {};

async function setup(t, instrumented) {
  const key = crypto.randomUUID(),
    worker = (role) => (instrumented ? { worker: probeWorker(role, key, dir) } : {});
  const { page } = await booted(chrome, t, { users: 'enforce', ...worker('survivor') });
  if (instrumented) await listen(page, key);
  await installPackage(page, 'wasm-coreutils');
  const mover = await peerTab(page, { name: 'k', ...worker('mover') });
  const third = await page.tab();
  await third.goto('/');
  await third.until(() => typeof window.boot === 'function');
  const seen = {};
  seen.made = await sh(page, tree(dir, BIG));
  seen.before = await sh(page, whole(dir));
  const began = performance.now();
  seen.moved = await sh(mover, `mv ${dir}/a ${dir}/b && echo moved`, 'k');
  const took = Math.round(performance.now() - began);
  seen.after = await sh(page, whole(dir));
  await kernelIn(third, { name: 'newcomer', ...worker('peer') });
  seen.meanwhile = await sh(third, whole(dir), 'newcomer');
  seen.marked = await sh(page, `stat -c '%a %u %F' ${dir}/b/lib/f1 ${dir}/b`);
  return { page, seen, took };
}

test(`uninstrumented control: a 400-file tree, a peer's directory rename, the survivor's and a booting peer's shells (#2430)`, {
  timeout: 600_000,
}, async (t) => {
  const { seen, took } = await setup(t, false);
  setups.plain = seen;
  t.diagnostic(JSON.stringify({ took, seen }));
  assert.deepEqual(seen.moved, ok('moved\n'));
  assert.ok(wholeAs(BIG)(seen.after.stdout), JSON.stringify(seen));
});

test(`instrumented workers give the uninstrumented results, keep every native method's shape and record both predicates with their known outcomes (#2430)`, {
  timeout: 600_000,
}, async (t) => {
  const { page, seen, took } = await setup(t, true);
  await sleep(500);
  const events = await probeEvents(page),
    report = await probed(page, 0, {
      dir,
      at: events[0]?.t ?? 0,
      name: 'setup',
      roles: ['survivor', 'peer'],
    }),
    boots = shapes(events),
    known = report.shells.survivor.map(predicates),
    peer = report.shells.peer.map(predicates),
    moves = Object.entries(report.replays).find(([k]) => k.startsWith('mover:'))?.[1];
  t.diagnostic(JSON.stringify({ took, seen, boots, known, peer, moves }));
  assert.ok(setups.plain, 'the uninstrumented control did not run');
  assert.deepEqual(seen, setups.plain);
  assert.deepEqual(
    boots.map((b) => b.role).sort(),
    ['mover', 'peer', 'survivor'],
    JSON.stringify(boots)
  );
  assert.ok(
    boots.every((b) => b.same),
    JSON.stringify(boots)
  );
  assert.equal(moves?.libMovesAfter, BIG, JSON.stringify(report.replays));
  const outcome = (p) => p && [p.path, p.ret === 0 ? 0 : p.errno];
  assert.deepEqual(
    known.map(({ a, b }) => [outcome(a), outcome(b)]),
    [
      [
        ['a', 0],
        ['b', 'ENOENT'],
      ],
      [
        ['a', 'ENOENT'],
        ['b', 0],
      ],
    ],
    JSON.stringify(report.shells.survivor)
  );
  assert.equal(peer.length, 1, JSON.stringify(report.shells.peer));
  assert.equal(peer[0].a?.errno, 'ENOENT', JSON.stringify(peer));
  assert.equal(peer[0].b?.ret, 0, JSON.stringify(peer));
});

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

async function instrumented(page, report, cut) {
  const mover = Object.entries(report.replays).find(([k]) => k.startsWith('mover:'))?.[1],
    shell = report.shells.survivor[0],
    seen = predicates(shell),
    boots = shapes(await probeEvents(page));
  assert.ok(
    ['survivor', 'mover'].every((role) => boots.some((b) => b.role === role)) &&
      boots.every((b) => b.same),
    'instrument: a native shape changed ' + JSON.stringify(boots)
  );
  assert.equal(mover?.libMovesBefore, cut, 'instrument: ' + JSON.stringify(report.replays));
  assert.ok(seen.a && seen.b, 'instrument: predicates not recorded ' + JSON.stringify(shell));
  return seen;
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
    const seen = await instrumented(page, probes, cut);
    assert.ok(wholeAs(BIG)(survivor.stdout), JSON.stringify({ cut, survivor, history, seen }));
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
  const seen = await instrumented(page, probes, 1);
  assert.ok(wholeAs(BIG)(survivor.stdout), JSON.stringify({ survivor, history, seen }));
});
