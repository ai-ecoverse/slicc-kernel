import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const MODES = ['sah-unsafe', 'sah-rw', 'sah-ro', 'writable'];
const PAGE_ACTIONS = [
  'rm-file',
  'rm-dir',
  'remove-handle',
  'rename-file',
  'move-file',
  'move-dir',
  'writable',
  'writable-keep',
  'get-file',
  'create-same',
];
const WORKER_ACTIONS = ['sah-unsafe', 'sah-rw', 'sah-ro', 'writable', 'rm', 'rename'];
const MUTATING = new Set([
  'rm-file',
  'rm-dir',
  'remove-handle',
  'rename-file',
  'move-file',
  'move-dir',
  'writable',
  'writable-keep',
]);

function helpers() {
  window.workers ??= {};
  window.spawnProbe = (name) => {
    const worker = new Worker('/handle-identity-worker.js');
    const waiting = new Map();
    let next = 0;
    worker.onmessage = ({ data }) => {
      const pending = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.error) pending.reject(new Error(data.error));
      else pending.resolve(data.value);
    };
    window.workers[name] = {
      worker,
      ask: (op, args = {}) =>
        new Promise((resolve, reject) => {
          next += 1;
          waiting.set(next, { resolve, reject });
          worker.postMessage({ id: next, op, ...args });
        }),
    };
    return true;
  };
  window.ask = (name, op, args) => window.workers[name].ask(op, args);
  window.stamp = () => performance.timeOrigin + performance.now();
  window.outcome = async (fn) => {
    try {
      const value = await fn();
      return value === undefined ? 'ok' : value;
    } catch (err) {
      return err?.name ?? String(err);
    }
  };
  window.dirAt = async (path, create = false) => {
    let dir = await navigator.storage.getDirectory();
    for (const part of path.split('/').filter(Boolean))
      dir = await dir.getDirectoryHandle(part, { create });
    return dir;
  };
  window.pageWrite = async (path, text, keep = false) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    const dir = await window.dirAt(parts.join('/'), true);
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable({
      keepExistingData: keep,
    });
    if (keep) await w.write({ type: 'write', position: 0, data: text });
    else await w.write(text);
    await w.close();
  };
  window.pageAct = (cell, action) =>
    window.outcome(async () => {
      const top = await window.dirAt(cell);
      const d = await top.getDirectoryHandle('d');
      const f = await d.getFileHandle('f');
      if (action === 'rm-file') return d.removeEntry('f');
      if (action === 'rm-dir') return top.removeEntry('d', { recursive: true });
      if (action === 'remove-handle') return typeof f.remove === 'function' ? f.remove() : 'absent';
      if (action === 'rename-file') return f.move('f-renamed');
      if (action === 'move-file') return f.move(await top.getDirectoryHandle('o'));
      if (action === 'move-dir') return d.move(top, 'd-moved');
      if (action === 'writable') return window.pageWrite(`${cell}/d/f`, 'PAGE');
      if (action === 'writable-keep') return window.pageWrite(`${cell}/d/f`, 'PG', true);
      if (action === 'get-file') return `read:${await (await f.getFile()).text()}`;
      if (action === 'create-same') return void (await d.getFileHandle('f', { create: true }));
      return 'unknown';
    });
  window.cellState = async (cell) => {
    const top = await window.dirAt(cell);
    const names = [];
    for await (const name of top.keys()) names.push(name);
    const f = await window.outcome(async () =>
      (await (await (await top.getDirectoryHandle('d')).getFileHandle('f')).getFile()).text()
    );
    return { names: names.sort().join(','), f };
  };
  return true;
}

async function prepared(t) {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => typeof window.boot === 'function');
  await page.evaluate(helpers);
  return page;
}

const ask = (page, name, op, args = {}) =>
  page.evaluate((n, o, a) => window.ask(n, o, a), name, op, args);

test('platform record: what a held FileSystemFileHandle, isSameEntry, getUniqueId and a held sync access handle or writable mean for identity on Chrome OPFS (#2449, #2675, #2676)', {
  timeout: 600_000,
}, async (t) => {
  const page = await prepared(t);
  const other = await page.tab();
  await other.goto('/');
  await other.until(() => typeof window.boot === 'function');
  await other.evaluate(helpers);
  await page.evaluate(() => window.spawnProbe('A') && window.spawnProbe('B'));
  const record = { userAgent: await page.evaluate(() => navigator.userAgent) };

  record.locatorStart = await ask(page, 'A', 'locatorStart', { base: 'loc' });
  await page.evaluate(async () => {
    await (await window.dirAt('loc')).removeEntry('f');
    await window.pageWrite('loc/f', 'NEW');
  });
  record.locator = await ask(page, 'A', 'locatorFinish');

  const pins = [];
  for (const mode of MODES) {
    const actions = [
      ...PAGE_ACTIONS.map((a) => ['page', a]),
      ['tab', 'rm-file'],
      ...WORKER_ACTIONS.map((a) => ['other-worker', a]),
      ...WORKER_ACTIONS.map((a) => ['holder-itself', a]),
    ];
    for (const [who, action] of actions) {
      const cell = `pin/${mode}/${who}-${action}`;
      await page.evaluate(async (c) => {
        await window.pageWrite(`${c}/d/f`, 'HELD');
        await window.dirAt(`${c}/o`, true);
      }, cell);
      const hold = await page.evaluate(
        (c, m) =>
          window.outcome(() => window.ask('A', 'hold', { key: c, path: `${c}/d/f`, mode: m })),
        cell,
        mode
      );
      let result;
      if (who === 'page')
        result = await page.evaluate((c, a) => window.pageAct(c, a), cell, action);
      else if (who === 'tab')
        result = await other.evaluate((c, a) => window.pageAct(c, a), cell, action);
      else
        result = await ask(page, who === 'holder-itself' ? 'A' : 'B', 'act', {
          path: `${cell}/d/f`,
          action,
        });
      const during = await page.evaluate((c) => window.cellState(c), cell);
      await ask(page, 'A', 'release', { key: cell });
      const retried =
        result !== 'ok' && who !== 'holder-itself' && (MUTATING.has(action) || who !== 'page')
          ? who === 'page' || who === 'tab'
            ? await page.evaluate((c, a) => window.pageAct(c, a), cell, action)
            : await ask(page, 'B', 'act', { path: `${cell}/d/f`, action })
          : undefined;
      pins.push({ mode, who, action, hold, result, during, ...(retried ? { retried } : {}) });
    }
  }
  record.pins = pins;

  await page.evaluate(() => window.pageWrite('anc/d/f', 'HELD'));
  await ask(page, 'A', 'hold', { key: 'anc', path: 'anc/d/f', mode: 'sah-unsafe' });
  const ancestor = {};
  ancestor.moveDir = await page.evaluate(() =>
    window.outcome(async () => {
      const top = await window.dirAt('anc');
      return (await top.getDirectoryHandle('d')).move(top, 'e');
    })
  );
  ancestor.heldWrite = await page.evaluate(() =>
    window.outcome(() => window.ask('A', 'heldWrite', { key: 'anc', text: 'XX' }))
  );
  ancestor.state = await page.evaluate(async () => {
    const top = await window.dirAt('anc');
    const names = [];
    for await (const name of top.keys()) names.push(name);
    const read = (p) =>
      window.outcome(async () => {
        const parts = p.split('/');
        return (
          await (await (await top.getDirectoryHandle(parts[0])).getFileHandle(parts[1])).getFile()
        ).text();
      });
    return { names: names.sort().join(','), d: await read('d/f'), e: await read('e/f') };
  });
  ancestor.removeAtNewPath = await page.evaluate(() =>
    window.outcome(async () => (await window.dirAt('anc/e')).removeEntry('f'))
  );
  ancestor.recreateOld = await page.evaluate(() =>
    window.outcome(() => window.pageWrite('anc/d/f', 'NEW-AT-D'))
  );
  ancestor.heldReads = await page.evaluate(() =>
    window.outcome(() => window.ask('A', 'heldRead', { key: 'anc' }))
  );
  await ask(page, 'A', 'release', { key: 'anc' });
  record.ancestor = ancestor;

  const release = {};
  await page.evaluate(async () => {
    await window.pageWrite('term/f', 'HELD');
    window.spawnProbe('C');
    await window.ask('C', 'hold', { key: 'term', path: 'term/f', mode: 'sah-unsafe' });
  });
  release.whileHeld = await page.evaluate(() =>
    window.outcome(async () => (await window.dirAt('term')).removeEntry('f'))
  );
  release.afterTerminate = await page.evaluate(async () => {
    window.workers.C.worker.terminate();
    const started = performance.now();
    for (;;) {
      const r = await window.outcome(async () => (await window.dirAt('term')).removeEntry('f'));
      if (r === 'ok' || performance.now() - started > 5000)
        return { r, ms: Math.round(performance.now() - started) };
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });
  const closing = await page.tab();
  await closing.goto('/');
  await closing.until(() => typeof window.boot === 'function');
  await closing.evaluate(helpers);
  await closing.evaluate(async () => {
    await window.pageWrite('tabclose/f', 'HELD');
    window.spawnProbe('T');
    await window.ask('T', 'hold', { key: 'tab', path: 'tabclose/f', mode: 'sah-unsafe' });
  });
  release.whileTabHolds = await page.evaluate(() =>
    window.outcome(async () => (await window.dirAt('tabclose')).removeEntry('f'))
  );
  await closing.close();
  release.afterTabClose = await page.evaluate(async () => {
    const started = performance.now();
    for (;;) {
      const r = await window.outcome(async () => (await window.dirAt('tabclose')).removeEntry('f'));
      if (r === 'ok' || performance.now() - started > 5000)
        return { r, ms: Math.round(performance.now() - started) };
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });
  record.release = release;

  console.log(`handle-identity record: ${JSON.stringify(record)}`);
  assert.equal(pins.length, MODES.length * (PAGE_ACTIONS.length + 1 + 2 * WORKER_ACTIONS.length));
  assert.equal(typeof record.locator.oldIsSameNew, 'boolean');
});

test('platform record: what FileSystemObserver reports, and how soon, for rewrites, removals, re-creations, renames and sync-access writes on Chrome OPFS (#2676)', {
  timeout: 300_000,
}, async (t) => {
  const page = await prepared(t);
  await page.evaluate(() => window.spawnProbe('A') && window.spawnProbe('B'));
  const observing = await ask(page, 'A', 'observe', { base: 'obs' });
  const steps = [
    'create',
    'rewrite',
    'remove',
    'recreate',
    'rename',
    'sah-write',
    'remove-recreate',
  ];
  const times = [];
  for (const name of steps) {
    const [at, result] = await page.evaluate(
      (n) =>
        window
          .outcome(async () => {
            const obs = await window.dirAt('obs');
            if (n === 'create') return window.pageWrite('obs/f', 'ONE');
            if (n === 'rewrite') return window.pageWrite('obs/f', 'TWO');
            if (n === 'remove') return obs.removeEntry('f');
            if (n === 'recreate') return window.pageWrite('obs/f', 'THREE');
            if (n === 'rename') return (await obs.getFileHandle('f')).move('g');
            if (n === 'sah-write')
              return window.ask('B', 'act', { path: 'obs/g', action: 'sah-unsafe' });
            await obs.removeEntry('g');
            return window.pageWrite('obs/g', 'FOUR');
          })
          .then((r) => [window.stamp(), r]),
      name
    );
    times.push({ name, at, result });
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  const records = observing === 'absent' ? [] : await ask(page, 'A', 'records');
  const seen = times.map((step, i) => {
    const end = times[i + 1]?.at ?? Number.POSITIVE_INFINITY;
    const mine = records.filter((r) => r.t >= step.at - 50 && r.t < end - 50);
    return {
      step: step.name,
      result: step.result,
      records: mine.map((r) => `${r.type}:${r.path}${r.from ? `<-${r.from}` : ''}`),
      firstMs: mine.length ? Math.round((mine[0].t - step.at) * 10) / 10 : null,
    };
  });
  console.log(`handle-identity observer: ${JSON.stringify({ observing, seen })}`);
  assert.equal(seen.length, steps.length);
});

test('platform record: per-operation cost of lookups, sync access handles held or opened per write, writables, isSameEntry, moves and an unpin-move-repin, and how many sync access handles one worker can hold, on Chrome OPFS (#2449, #2675, #2676)', {
  timeout: 600_000,
}, async (t) => {
  const page = await prepared(t);
  await page.evaluate(() => window.spawnProbe('A') && window.spawnProbe('B'));
  const cost = await ask(page, 'A', 'cost', { base: 'cost', n: 200 });
  const many = await ask(page, 'B', 'many', { base: 'many', n: 2000 });
  console.log(`handle-identity cost: ${JSON.stringify({ cost, many })}`);
  assert.ok(cost.lookup.n === 200);
});

const HOLDER = (dir) =>
  `exec 3<>${dir}/k; printf HELD-1 >&3; : > ${dir}/opened; until [ -e ${dir}/go ]; do :; done; printf LATE >&3 2>/dev/null; w=$?; exec 3>&-; printf write=$w > ${dir}/closed`;

test('baseline record: in the page, what a later write by bash through a descriptor reaches after the file it holds is removed through the page OPFS API and the name is made again by the page or by a plain redirection, against guest rm and no-removal controls (#2676)', {
  timeout: 300_000,
}, async (t) => {
  const { page, bash } = await booted(chrome, t);
  const stored = (path) =>
    page.evaluate(
      async (p) => ((await window.opfs.exists(p)) ? window.opfs.read(p) : 'absent'),
      path.slice(1)
    );
  const outside = (dir) =>
    page.evaluate(async (parts) => {
      let at = await navigator.storage.getDirectory();
      for (const part of parts) at = await at.getDirectoryHandle(part);
      await at.removeEntry('k');
    }, dir.slice(1).split('/'));
  const rows = [
    ['none', null],
    ['outside-rm', null],
    ['outside-rm', 'page'],
    ['outside-rm', 'redirect'],
    ['guest-rm', 'redirect'],
  ];
  const got = [];
  for (const [i, [removal, remake]] of rows.entries()) {
    const dir = `/home/r76${i}`;
    const setup = await bash(`rm -rf ${dir} && mkdir -p ${dir} && printf ORIGINAL > ${dir}/k`, {
      cwd: '/',
    });
    assert.equal(setup.status, 0, setup.stderr);
    await page.evaluate((s) => {
      window.holding = window.kernel.run(['bash', '-c', s], { cwd: '/' });
    }, HOLDER(dir));
    while ((await stored(`${dir}/opened`)) === 'absent')
      await new Promise((resolve) => setTimeout(resolve, 10));
    if (removal === 'outside-rm') await outside(dir);
    if (removal === 'guest-rm') assert.equal((await bash(`rm ${dir}/k`, { cwd: '/' })).status, 0);
    if (remake === 'page')
      await page.evaluate((p) => window.opfs.write(p, 'OUTSIDE-NEW'), `${dir.slice(1)}/k`);
    if (remake === 'redirect') {
      const made = await bash(`printf PLAIN-NEW > ${dir}/k`, { cwd: '/' });
      assert.equal(made.status, 0, made.stderr);
    }
    const beforeLate = await stored(`${dir}/k`);
    await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/go`);
    const held = await page.evaluate(() => window.holding);
    got.push({
      removal,
      remake,
      beforeLate,
      afterClose: await stored(`${dir}/k`),
      old: await stored(`${dir}/closed`),
      holder: held.status,
    });
  }
  console.log(`handle-identity baseline: ${JSON.stringify(got)}`);
  assert.equal(got.length, rows.length);
});
