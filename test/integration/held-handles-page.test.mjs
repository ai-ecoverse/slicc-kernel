import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
const HOLD = { holdFiles: true };
after(() => chrome.close());

const HOLDER = [
  'mkdir -p /node_modules/holder',
  `echo '{"name":"holder","slicc":{"commands":{"holder":{"abi":"js","module":"main.mjs"}}}}' > /node_modules/holder/package.json`,
  "cat > /node_modules/holder/main.mjs <<'EOF'",
  'export default async function main(ctx) {',
  '  const [, path, dir, mode] = ctx.argv;',
  '  const enc = (s) => new TextEncoder().encode(s);',
  '  const wait = async (name) => {',
  "    while (!(await ctx.fs.exists(dir + '/' + name))) await new Promise((r) => setTimeout(r, 5));",
  '  };',
  '  const tried = async (op) => {',
  '    try {',
  "      return (await op()) ?? 'ok';",
  '    } catch (err) {',
  '      return String(err?.code ?? err);',
  '    }',
  '  };',
  "  const append = mode === 'append';",
  '  const f = await ctx.open(path, append ? { write: true, append: true } : { read: true, write: true });',
  "  await f.write(0, enc(append ? 'A1' : 'CHANGED'));",
  '  await f.sync();',
  "  await ctx.fs.writeFile(dir + '/opened', '');",
  "  await wait('made');",
  "  const w = await tried(async () => void (await f.write(0, enc(append ? 'A2' : 'LATE')), await f.sync()));",
  '  const c = await tried(() => f.close());',
  "  await ctx.fs.writeFile(dir + '/closed', 'write=' + w + ' close=' + c);",
  '}',
  'EOF',
  'echo installed',
].join('\n');

const stored = (page, path) =>
  page.evaluate(async (p) => {
    const parts = p.split('/').filter(Boolean);
    const name = parts.pop();
    try {
      let at = await navigator.storage.getDirectory();
      for (const part of parts) at = await at.getDirectoryHandle(part);
      return await (await (await at.getFileHandle(name)).getFile()).text();
    } catch (err) {
      return err?.name === 'NotFoundError' ? 'absent' : String(err);
    }
  }, path);

async function until(page, path) {
  for (let i = 0; i < 6000; i++) {
    if ((await stored(page, path)) !== 'absent') return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`${path} never appeared`);
}

const outside = (page, op, path) =>
  page.evaluate(
    async ({ op, path }) => {
      const parts = path.split('/').filter(Boolean);
      const name = parts.pop();
      let at = await navigator.storage.getDirectory();
      for (const part of parts) at = await at.getDirectoryHandle(part);
      const put = async (dir, file, text) => {
        const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
        await w.write(text);
        await w.close();
      };
      const ops = {
        restore: () => put(at, name, 'RESTORED'),
        outsideNew: async () => {
          await at.removeEntry(name);
          await put(at, name, 'OUTSIDE-NEW');
        },
        place: async () => {
          await at.removeEntry(name, { recursive: true });
          await put(await at.getDirectoryHandle(name, { create: true }), 'data', 'PLACED');
        },
        rotate: async () => {
          await (await at.getFileHandle(name)).move(at, `${name}.1`);
          await put(at, name, 'P1');
        },
        renameOver: async () => {
          await put(at, `${name}.new`, 'RENAMED');
          await (await at.getFileHandle(`${name}.new`)).move(at, name);
        },
        integrity: () =>
          navigator.locks.request('slicc-storage-writers', { mode: 'shared' }, async () => {
            const file = await at.getFileHandle(name);
            const size = (await file.getFile()).size;
            const w = await file.createWritable({ keepExistingData: true });
            await w.seek(size);
            await w.write('INTEGRITY');
            await w.close();
          }),
        dirReplace: async () => {
          await at.removeEntry(name, { recursive: true });
          await put(await at.getDirectoryHandle(name, { create: true }), 'f', 'REUSED');
        },
      };
      const began = performance.now();
      const error = await ops[op]().then(
        () => null,
        (err) => err.name
      );
      return { error, fast: performance.now() - began < 1000 };
    },
    { op, path }
  );

const FLOWS = [
  ['bios restores a file a program holds open (#2676)', 'restore', '/os/hh/app.js', '', 'rw'],
  [
    'the page removes a file a program holds open and writes a new one at its name (#2676, #2675)',
    'outsideNew',
    '/root/hh/k',
    '',
    'rw',
  ],
  [
    "bios's installer removes and places a package tree a program holds a file of open",
    'place',
    '/node_modules/hhpkg',
    '/data',
    'rw',
  ],
  [
    'the page rotates a log a program holds open',
    'rotate',
    '/var/log/slicc/hh-denials.log',
    '',
    'append',
  ],
  [
    "bios's service worker appends to its integrity log under slicc-storage-writers while a program holds it open",
    'integrity',
    '/var/log/slicc/hh-integrity.log',
    '',
    'append',
  ],
  [
    'the page removes the directory of a file a program holds open for appending and reuses its name (#2449)',
    'dirReplace',
    '/root/hhd',
    '/f',
    'append',
  ],
];

test('with holdFiles in every kernel tab, a page or service worker that writes, removes or moves a file a kernel program holds open for writing, without requestRelease, gets NoModificationAllowedError at once, the file stays as it was, and the program keeps writing to it (#2449, #2675, #2676)', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t, HOLD);
  assert.deepEqual(await sh(page, HOLDER), ok('installed\n'));
  const got = [];
  for (const [i, [what, op, path, inside, mode]] of FLOWS.entries()) {
    const file = path + inside;
    const dir = `/root/hhs${i}`;
    const parent = file.slice(0, file.lastIndexOf('/'));
    assert.deepEqual(
      await sh(
        page,
        `rm -rf ${dir} ${path} && mkdir -p ${dir} ${parent} && printf ORIGINAL > ${file} && printf PKG > ${parent}/sibling && echo ready`
      ),
      ok('ready\n')
    );
    await page.evaluate(
      ([f, d, m]) => {
        window.holding = window.kernel.run(['holder', f, d, m], { cwd: '/' });
      },
      [file, dir, mode]
    );
    await until(page, `${dir}/opened`);
    const tried = await outside(page, op, path);
    await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/made`);
    const held = await page.evaluate(() => window.holding);
    assert.equal(held.status, 0, held.stderr);
    got.push({
      what,
      ...tried,
      old: await stored(page, `${dir}/closed`),
      at: await stored(page, file),
      sibling: await stored(page, `${parent}/sibling`),
    });
  }
  console.log(JSON.stringify(got));
  const kept = (what, mode) => ({
    what,
    error: 'NoModificationAllowedError',
    fast: true,
    old: 'write=ok close=ok',
    at: mode === 'append' ? 'ORIGINALA1A2' : 'LATEGEDL',
    sibling: 'PKG',
  });
  assert.deepEqual(
    got,
    FLOWS.map(([what, , , , mode]) => kept(what, mode))
  );
});

test('the hold ends when the program closes the file, so the page can write it after, and when the tab running the program closes', {
  timeout: 300_000,
}, async (t) => {
  const { page } = await booted(chrome, t, HOLD);
  const other = await peerTab(page, HOLD);
  assert.deepEqual(await sh(page, HOLDER), ok('installed\n'));
  assert.deepEqual(
    await sh(
      page,
      'mkdir -p /root/hhe /root/hhe2 /os/hhe && printf ORIGINAL > /os/hhe/a && printf ORIGINAL > /os/hhe/b && echo ready'
    ),
    ok('ready\n')
  );
  await page.evaluate(() => {
    window.holding = window.kernel.run(['holder', '/os/hhe/a', '/root/hhe', 'rw'], { cwd: '/' });
  });
  await until(page, '/root/hhe/opened');
  const during = await outside(page, 'restore', '/os/hhe/a');
  await page.evaluate(() => window.opfs.write('root/hhe/made', ''));
  assert.equal((await page.evaluate(() => window.holding)).status, 0);
  const afterClose = await outside(page, 'restore', '/os/hhe/a');
  await other.evaluate(() => {
    window.holding = window.kernel.run(['holder', '/os/hhe/b', '/root/hhe2', 'rw'], { cwd: '/' });
  });
  await until(page, '/root/hhe2/opened');
  const peerHeld = await outside(page, 'restore', '/os/hhe/b');
  await other.close();
  let afterTab;
  for (let i = 0; i < 50; i++) {
    afterTab = await outside(page, 'restore', '/os/hhe/b');
    if (afterTab.error === null) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(
    {
      during: during.error,
      afterClose: afterClose.error,
      peerHeld: peerHeld.error,
      afterTab: afterTab.error,
      a: await stored(page, '/os/hhe/a'),
      b: await stored(page, '/os/hhe/b'),
    },
    {
      during: 'NoModificationAllowedError',
      afterClose: null,
      peerHeld: 'NoModificationAllowedError',
      afterTab: null,
      a: 'RESTORED',
      b: 'RESTORED',
    }
  );
});

for (const [where, peer] of [
  ['another tab', true],
  ['the same kernel', false],
])
  test(`a kernel's mv, rm and rewrite of a file a program holds open for writing in ${where} succeed, and the program's writes follow the moved file, keep the removed one and land in the rewritten one (#2738)`, {
    timeout: 300_000,
  }, async (t) => {
    const { page } = await booted(chrome, t, HOLD);
    const other = peer ? await peerTab(page, HOLD) : page;
    assert.deepEqual(await sh(page, HOLDER), ok('installed\n'));
    const got = {};
    for (const [step, script] of [
      ['mv', 'mv f g && echo done'],
      ['rm', 'rm f && echo done'],
      ['rewrite', 'printf NEW > f && echo done'],
    ]) {
      const dir = `/root/hc-${step}`;
      assert.deepEqual(
        await sh(
          page,
          `rm -rf ${dir} && mkdir -p ${dir} && printf ORIGINAL > ${dir}/f && echo ready`
        ),
        ok('ready\n')
      );
      await page.evaluate(
        ([f, d]) => {
          window.holding = window.kernel.run(['holder', f, d, 'rw'], { cwd: '/' });
        },
        [`${dir}/f`, dir]
      );
      await until(page, `${dir}/opened`);
      const ran = await sh(other, `cd ${dir} && ${script}`);
      await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/made`);
      const held = await page.evaluate(() => window.holding);
      assert.equal(held.status, 0, held.stderr);
      got[step] = {
        ran,
        old: await stored(page, `${dir}/closed`),
        f: await stored(page, `${dir}/f`),
        ...(step === 'mv' ? { g: await stored(page, `${dir}/g`) } : {}),
      };
    }
    assert.deepEqual(got, {
      mv: { ran: ok('done\n'), old: 'write=ok close=ok', f: 'absent', g: 'LATEGEDL' },
      rm: { ran: ok('done\n'), old: 'write=ok close=ok', f: 'absent' },
      rewrite: { ran: ok('done\n'), old: 'write=ok close=ok', f: 'LATE' },
    });
  });

async function heldBy(tab, file, dir) {
  await tab.evaluate(
    ([f, d]) => {
      window.holdings ??= {};
      window.holdings[d] = window.kernel.run(['holder', f, d, 'rw'], { cwd: '/' });
    },
    [file, dir]
  );
}

async function letGo(page, tab, dir) {
  await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/made`);
  const held = await tab.evaluate((d) => window.holdings[d], dir);
  assert.equal(held.status, 0, held.stderr);
}

test("a file that is held open can't be replaced by a rename in another tab", {
  timeout: 300_000,
}, async (t) => {
  const { page } = await booted(chrome, t, HOLD);
  const other = await peerTab(page, HOLD);
  assert.deepEqual(await sh(page, HOLDER), ok('installed\n'));
  const setup = 'mkdir -p /root/hhr /os/hhr && cd /os/hhr && printf ORIGINAL > a && printf OLD > b';
  assert.deepEqual(await sh(page, `${setup} && echo ready`), ok('ready\n'));
  await heldBy(page, '/os/hhr/a', '/root/hhr');
  await until(page, '/root/hhr/opened');
  const handle = { held: await outside(other, 'renameOver', '/os/hhr/a') };
  await letGo(page, page, '/root/hhr');
  handle.kept = await stored(page, '/os/hhr/a');
  handle.closed = await outside(other, 'renameOver', '/os/hhr/a');
  handle.now = await stored(page, '/os/hhr/a');
  await page.evaluate(async () => {
    const os = await (await navigator.storage.getDirectory()).getDirectoryHandle('os');
    const file = await (await os.getDirectoryHandle('hhr')).getFileHandle('b');
    window.writing = await file.createWritable({ keepExistingData: true });
    await window.writing.write('NEW');
  });
  const stream = { held: await outside(other, 'renameOver', '/os/hhr/b') };
  await page.evaluate(() => window.writing.close());
  stream.kept = await stored(page, '/os/hhr/b');
  stream.closed = await outside(other, 'renameOver', '/os/hhr/b');
  stream.now = await stored(page, '/os/hhr/b');
  const refused = { error: 'NoModificationAllowedError', fast: true };
  const renamed = { closed: { error: null, fast: true }, now: 'RENAMED' };
  assert.deepEqual(
    { handle, stream },
    {
      handle: { held: refused, kept: 'LATEGEDL', ...renamed },
      stream: { held: refused, kept: 'NEW', ...renamed },
    }
  );
});

for (const [what, options, peer] of [
  ['without holdFiles, Chrome behaves as before: the page', {}, null],
  [
    'when another kernel tab on the root runs without holdFiles, a tab with it holds nothing: the page',
    HOLD,
    {},
  ],
])
  test(`${what} writes a file a program holds open for writing`, {
    timeout: 300_000,
  }, async (t) => {
    const { page } = await booted(chrome, t, options);
    if (peer) await peerTab(page, peer);
    assert.deepEqual(await sh(page, HOLDER), ok('installed\n'));
    assert.deepEqual(
      await sh(page, 'mkdir -p /root/hho /os/hho && printf ORIGINAL > /os/hho/a && echo ready'),
      ok('ready\n')
    );
    await heldBy(page, '/os/hho/a', '/root/hho');
    await until(page, '/root/hho/opened');
    const tried = await outside(page, 'restore', '/os/hho/a');
    await letGo(page, page, '/root/hho');
    assert.deepEqual(tried, { error: null, fast: true });
  });

test('a kernel tab without holdFiles that starts while files are held makes every tab let go of them, and once it closes only files opened after hold again', {
  timeout: 300_000,
}, async (t) => {
  const { page } = await booted(chrome, t, HOLD);
  assert.deepEqual(await sh(page, HOLDER), ok('installed\n'));
  assert.deepEqual(
    await sh(
      page,
      'mkdir -p /root/hha /root/hhb /os/hha && printf ORIGINAL > /os/hha/a && printf ORIGINAL > /os/hha/b && echo ready'
    ),
    ok('ready\n')
  );
  await heldBy(page, '/os/hha/a', '/root/hha');
  await until(page, '/root/hha/opened');
  const before = await outside(page, 'restore', '/os/hha/a');
  const plain = await peerTab(page);
  let dropped;
  for (let i = 0; i < 100; i++) {
    dropped = await outside(page, 'restore', '/os/hha/a');
    if (dropped.error === null) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await plain.close();
  const tabs = () =>
    page.evaluate(async () => {
      const held = (await navigator.locks.query()).held ?? [];
      return held.filter((lock) => lock.name.startsWith('slicc-kernel-dirs:slicc-kernel:watch:'))
        .length;
    });
  for (let i = 0; i < 100 && (await tabs()) > 1; i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 1200));
  await heldBy(page, '/os/hha/b', '/root/hhb');
  await until(page, '/root/hhb/opened');
  const fresh = await outside(page, 'restore', '/os/hha/b');
  const old = await outside(page, 'outsideNew', '/os/hha/a');
  await letGo(page, page, '/root/hha');
  await letGo(page, page, '/root/hhb');
  assert.deepEqual(
    {
      before: before.error,
      dropped: dropped.error,
      fresh: fresh.error,
      old: old.error,
      b: await stored(page, '/os/hha/b'),
    },
    {
      before: 'NoModificationAllowedError',
      dropped: null,
      fresh: 'NoModificationAllowedError',
      old: null,
      b: 'LATEGEDL',
    }
  );
});

const SYNC_HOLDER = [
  'mkdir -p /node_modules/syncholder /node_modules/flusher',
  `echo '{"name":"syncholder","slicc":{"commands":{"syncholder":{"abi":"js","module":"main.mjs"}}}}' > /node_modules/syncholder/package.json`,
  `echo '{"name":"flusher","slicc":{"commands":{"flusher":{"abi":"js","module":"main.mjs"}}}}' > /node_modules/flusher/package.json`,
  "cat > /node_modules/syncholder/main.mjs <<'EOF'",
  'export default async function main(ctx) {',
  '  const [, path, dir] = ctx.argv;',
  '  const s = ctx.sync;',
  '  const nap = new Int32Array(new SharedArrayBuffer(4));',
  '  const f = s.open(path, { read: true, write: true });',
  "  s.fs.writeFile(dir + '/opened', '');",
  "  while (!s.fs.exists(dir + '/made')) Atomics.wait(nap, 0, 0, 5);",
  '  f.close();',
  '}',
  'EOF',
  "cat > /node_modules/flusher/main.mjs <<'EOF'",
  'export default async function main(ctx) {',
  '  const [, path, tag, out] = ctx.argv;',
  '  const got = [];',
  '  for (let i = 0; i < 6; i++) {',
  '    try {',
  '      await ctx.fs.writeFile(path, (tag + i).repeat(400));',
  "      got.push('ok');",
  '    } catch (err) {',
  '      got.push(String(err?.code ?? err));',
  '    }',
  '  }',
  "  await ctx.fs.writeFile(out, got.join(' '));",
  '}',
  'EOF',
  'echo installed',
].join('\n');

test('two tabs with holdFiles that both hold a file and write it whole or rename it at the same moment both succeed, one after the other, and the file is one of the two writes, whole', {
  timeout: 300_000,
}, async (t) => {
  const { page } = await booted(chrome, t, HOLD);
  const other = await peerTab(page, HOLD);
  assert.deepEqual(await sh(page, SYNC_HOLDER), ok('installed\n'));
  assert.deepEqual(
    await sh(
      page,
      'rm -rf /root/ht && mkdir -p /root/ht/a /root/ht/b && printf ORIGINAL > /root/ht/f && echo ready'
    ),
    ok('ready\n')
  );
  const hold = (tab, d) =>
    tab.evaluate((dir) => {
      window.syncHolding = window.kernel.run(['syncholder', '/root/ht/f', dir], { cwd: '/' });
    }, d);
  await hold(page, '/root/ht/a');
  await hold(other, '/root/ht/b');
  await until(page, '/root/ht/a/opened');
  await until(page, '/root/ht/b/opened');
  const flush = (tab, tag) =>
    tab.evaluate(
      (g) => window.kernel.run(['flusher', '/root/ht/f', g, `/root/ht/${g}.out`], { cwd: '/' }),
      tag
    );
  const flushed = await Promise.all([flush(page, 'A'), flush(other, 'B')]);
  const outs = [await stored(page, '/root/ht/A.out'), await stored(page, '/root/ht/B.out')];
  const final = await stored(page, '/root/ht/f');
  const whole = [];
  for (const tag of ['A', 'B']) for (let i = 0; i < 6; i++) whole.push((tag + i).repeat(400));
  const moved = await Promise.all([
    sh(page, 'mv /root/ht/f /root/ht/ga'),
    sh(other, 'mv /root/ht/f /root/ht/gb'),
  ]);
  await page.evaluate(() => window.opfs.write('root/ht/a/made', ''));
  await page.evaluate(() => window.opfs.write('root/ht/b/made', ''));
  const held = [
    await page.evaluate(() => window.syncHolding),
    await other.evaluate(() => window.syncHolding),
  ];
  assert.deepEqual(
    {
      flushed: flushed.map((r) => r.status),
      outs,
      whole: whole.includes(final),
      moved: moved.map((r) => r.status).sort(),
      busy: moved.some((r) => /busy/i.test(r.stderr)),
      held: held.map((r) => r.status),
    },
    {
      flushed: [0, 0],
      outs: ['ok ok ok ok ok ok', 'ok ok ok ok ok ok'],
      whole: true,
      moved: [0, 1],
      busy: false,
      held: [0, 0],
    }
  );
});
