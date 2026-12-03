import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import {
  acks,
  kernelIn,
  PEER_WORKER,
  peerTab,
  RMTREE,
  sh,
  tree,
  untilFound,
  whole,
  wholeAs,
} from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 120;
const BIG = 400;

test('a peer that misses the rename notice still never sees the tree half moved, since it checks the held rename locks at most every 100 ms (#1140)', {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page, { worker: `${PEER_WORKER}?deaf=1` });
  const dir = '/root/rl';
  for (let round = 0; round < 4; round++) {
    assert.deepEqual(await sh(page, tree(dir, BIG)), ok('made\n'));
    await page.evaluate((d) => {
      window.mv = window.kernel.run(['mv', `${d}/a`, `${d}/b`], { cwd: '/' });
    }, dir);
    await untilFound(page, `${dir.slice(1)}/b/lib`);
    await sleep(150);
    const deaf = await sh(other, whole(dir));
    assert.ok(wholeAs(BIG)(deaf.stdout), `deaf peer, round ${round}: ${deaf.stdout}`);
    assert.equal((await page.evaluate(() => window.mv)).status, 0);
  }
});

test('a tab that joins the root in the middle of a directory rename never sees the tree half moved (#1140)', {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const dir = '/root/rj';
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(await sh(page, tree(dir, BIG)), ok('made\n'));
    await page.evaluate((d) => {
      window.mv = window.kernel.run(['mv', `${d}/a`, `${d}/b`], { cwd: '/' });
    }, dir);
    await untilFound(page, `${dir.slice(1)}/b/lib`);
    const late = await page.tab();
    await late.goto('/');
    await late.until(() => typeof window.boot === 'function');
    await kernelIn(late);
    const joiner = await sh(late, whole(dir));
    assert.ok(wholeAs(BIG)(joiner.stdout), `joiner, round ${round}: ${joiner.stdout}`);
    const moved = await page.evaluate(() => window.mv);
    assert.equal(moved.status, 0, moved.stderr);
    await late.evaluate(() => window.kernel.terminate());
    await late.close();
  }
});

const COUNT = (dir) =>
  `shopt -s globstar nullglob; f=(${dir}/**/lib/f*); echo \${#f[@]}; cat "\${f[@]}" | sort -u | wc -l`;

test('two tabs renaming nested directories at once never hang and keep every file exactly once; unrelated renames do not wait for each other (#1140)', {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page);
  const dir = '/root/rn';
  const outcomes = new Map();
  for (let round = 0; round < 8; round++) {
    assert.deepEqual(await sh(page, `${tree(`${dir}/t`, FILES)} && rm -rf ${dir}/u`), ok('made\n'));
    const [outer, inner] = await Promise.all([
      sh(page, `mv ${dir}/t ${dir}/u 2>&1; echo $?`),
      sh(other, `mv ${dir}/t/a ${dir}/t/b 2>&1; echo $?`),
    ]);
    const key = `${outer.stdout.trim().split('\n').at(-1)} ${inner.stdout.trim().split('\n').at(-1)}`;
    outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
    for (const r of [outer, inner]) {
      assert.match(r.stdout, /^(0|.*No such file or directory[\s\S]*1)\n$/, r.stdout);
    }
    assert.deepEqual(await sh(other, COUNT(dir)), ok(`${FILES}\n${FILES}\n`), `round ${round}`);
  }
  console.log(`nested outcomes: ${JSON.stringify([...outcomes])}`);
  assert.deepEqual(
    await sh(page, `${tree(`${dir}/p`, FILES)} && cp -r ${dir}/p/a ${dir}/p/ab && echo copied`),
    ok('made\ncopied\n')
  );
  const before = [await acks(page), await acks(other)];
  const [left, right] = await Promise.all([
    sh(page, `mv ${dir}/p/a ${dir}/p/a2 && echo moved`),
    sh(other, `mv ${dir}/p/ab ${dir}/p/ab2 && echo moved`),
  ]);
  assert.deepEqual([left, right], [ok('moved\n'), ok('moved\n')]);
  const afterwards = [await acks(page), await acks(other)];
  assert.deepEqual(
    afterwards.map((a, i) => a.waits - before[i].waits),
    [0, 0],
    JSON.stringify({ before, afterwards })
  );
});

test("a peer's exclusive create into the source or the destination of a directory rename lands exactly once or fails cleanly (#1140)", {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page);
  const dir = '/root/rx';
  for (let round = 0; round < 6; round++) {
    assert.deepEqual(await sh(page, tree(dir, BIG)), ok('made\n'));
    await page.evaluate((d) => {
      window.mv = window.kernel.run(['mv', `${d}/a`, `${d}/b`], { cwd: '/' });
    }, dir);
    await untilFound(page, `${dir.slice(1)}/b/lib`);
    const made = await sh(
      other,
      `set -C; (echo x > ${dir}/a/new) 2>/dev/null; echo "src $?"; (echo y > ${dir}/b/new2) 2>/dev/null; echo "dst $?"`
    );
    assert.equal((await page.evaluate(() => window.mv)).status, 0);
    const [src, dst] = made.stdout
      .trim()
      .split('\n')
      .map((line) => line.split(' ')[1]);
    const found = await sh(
      page,
      `cd ${dir}; ls -d */new */new2 2>/dev/null | sort | tr '\\n' ' '; echo`
    );
    const expect = `${src === '0' ? 'b/new ' : ''}${dst === '0' ? 'b/new2 ' : ''}\n`;
    assert.equal(found.stdout, expect, `round ${round}: ${made.stdout}`);
    const seen = await sh(other, whole(dir));
    assert.ok(wholeAs(BIG)(seen.stdout), seen.stdout);
  }
});

const rootWithModules = (page, dir) =>
  page.evaluate(async (d) => {
    const top = await navigator.storage.getDirectory();
    const copy = async (from, to) => {
      for await (const entry of from.values()) {
        if (entry.kind === 'directory') {
          await copy(entry, await to.getDirectoryHandle(entry.name, { create: true }));
          continue;
        }
        const w = await (await to.getFileHandle(entry.name, { create: true })).createWritable();
        await w.write(await entry.getFile());
        await w.close();
      }
    };
    const root = await top.getDirectoryHandle(d, { create: true });
    await copy(
      await top.getDirectoryHandle('node_modules'),
      await root.getDirectoryHandle('node_modules', { create: true })
    );
  }, dir);

test('a directory rename in one shared OPFS root does not stall the peers of another root on the same origin (#1314)', {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page);
  await rootWithModules(page, 'rooty');
  for (const tab of [page, other]) {
    await tab.evaluate(async () => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('rooty', {
        create: true,
      });
      await window.secondKernel({ root }, 'y');
    });
  }
  const shared = async () =>
    Number((await sh(page, 'cat /proc/sys/kernel/slicc_shared_root', 'y')).stdout);
  for (let i = 0; i < 300 && (await shared()) !== 1; i++) await sleep(100);
  assert.equal(await shared(), 1);
  assert.deepEqual(await sh(page, 'mkdir -p /r && echo y > /r/f && echo ok', 'y'), ok('ok\n'));
  const dir = '/root/rs';
  let overlapped = 0;
  for (let round = 0; round < 6 && overlapped < 3; round++) {
    assert.deepEqual(await sh(page, tree(dir, BIG)), ok('made\n'));
    await page.evaluate((d) => {
      window.mvDone = false;
      window.mv = window.kernel.run(['mv', `${d}/a`, `${d}/b`], { cwd: '/' });
      window.mv.then(() => {
        window.mvDone = true;
      });
    }, dir);
    await untilFound(page, `${dir.slice(1)}/b/lib`);
    const r = await sh(other, 'cat /r/f', 'y');
    const during = !(await page.evaluate(() => window.mvDone));
    assert.deepEqual(r, ok('y\n'));
    assert.equal((await page.evaluate(() => window.mv)).status, 0);
    if (during) overlapped++;
  }
  assert.equal(overlapped, 3, 'a call on root y waited for the rename on root x to end');
});

test('a shared root whose metadata name holds an unpaired surrogate still renames a directory (#1339 review)', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  const other = await peerTab(page);
  await rootWithModules(page, 'rootz');
  for (const tab of [page, other]) {
    await tab.evaluate(async () => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('rootz');
      await window.secondKernel({ root, metadata: 'z:%\uD800' }, 'z');
    });
  }
  const shared = async () =>
    Number((await sh(page, 'cat /proc/sys/kernel/slicc_shared_root', 'z')).stdout);
  for (let i = 0; i < 300 && (await shared()) !== 1; i++) await sleep(100);
  assert.equal(await shared(), 1);
  assert.deepEqual(
    await sh(
      page,
      'mkdir -p /s/a/lib && echo x > /s/a/lib/f && mv /s/a /s/b && cat /s/b/lib/f',
      'z'
    ),
    ok('x\n')
  );
  assert.deepEqual(await sh(other, 'cat /s/b/lib/f', 'z'), ok('x\n'));
});

test("a peer's removal or rename of the parent of a tree being renamed waits for the rename, so nothing is left half moved (#1338)", {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page);
  assert.deepEqual(await sh(other, RMTREE), ok('installed\n'));
  const dir = '/root/rp';
  for (const [label, change, left] of [
    ['rm', `rmtree ${dir}/p`, ''],
    ['mv', `mv ${dir}/p ${dir}/q`, `q\n`],
  ]) {
    assert.deepEqual(
      await sh(page, `rm -rf ${dir} && mkdir -p ${dir}/p && echo made`),
      ok('made\n')
    );
    assert.deepEqual(await sh(page, tree(`${dir}/p`, BIG)), ok('made\n'));
    await page.evaluate((d) => {
      window.mv = window.kernel.run(['mv', `${d}/p/a`, `${d}/p/b`], { cwd: '/' });
    }, dir);
    await untilFound(page, `${dir.slice(1)}/p/b/lib`);
    const changed = await sh(other, change);
    const moved = await page.evaluate(() => window.mv);
    assert.equal(changed.status, 0, `${label}: ${changed.stderr}`);
    assert.equal(moved.status, 0, `${label}: mv ${moved.stderr}`);
    assert.deepEqual(await sh(page, `ls -A ${dir}`), ok(left), label);
    if (left) {
      const kept = await sh(page, whole(`${dir}/q`));
      assert.ok(
        wholeAs(BIG)(kept.stdout) && kept.stdout.startsWith('b '),
        `${label}: ${kept.stdout}`
      );
    }
  }
});

test('a directory rename that copies is EBUSY, with nothing moved, while a tab running a kernel without rename acks shares the root, and works once that tab is gone (#1309)', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const old = await peerTab(page, { worker: `${PEER_WORKER}?old=1` });
  const dir = '/root/ro';
  assert.deepEqual(await sh(page, tree(dir, 40)), ok('made\n'));
  const refused = await sh(page, `mv ${dir}/a ${dir}/b; echo "mv $?"`);
  assert.match(refused.stdout, /mv 1\n$/, JSON.stringify(refused));
  assert.match(refused.stderr, /Resource busy/);
  assert.ok(wholeAs(40)((await sh(page, whole(dir))).stdout), 'the tree is whole and unmoved');
  await old.evaluate(() => window.kernel.terminate());
  await old.close();
  const began = performance.now();
  let moved;
  for (let i = 0; i < 100; i++) {
    moved = await sh(page, `mv ${dir}/a ${dir}/b 2> /dev/null && echo moved`);
    if (moved.stdout === 'moved\n') break;
    await sleep(50);
  }
  const took = performance.now() - began;
  console.log(`#1309: a closed old tab stopped blocking renames after ${Math.round(took)} ms`);
  assert.equal(moved.stdout, 'moved\n');
  assert.ok(took < 5000, `${took} ms`);
  assert.ok(wholeAs(40)((await sh(page, whole(dir))).stdout));
});
