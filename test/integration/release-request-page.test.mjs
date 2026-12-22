import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';
import { kernelIn, peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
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

async function released(page, flow, path, reason) {
  return page.evaluate(
    async ({ flow, path, reason }) => {
      const { requestRelease } = await import('/dist/index.js');
      const parts = path.split('/').filter(Boolean);
      const name = parts.pop();
      let at = await navigator.storage.getDirectory();
      for (const part of parts) at = await at.getDirectoryHandle(part);
      const put = async (dir, file, text) => {
        const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
        await w.write(text);
        await w.close();
      };
      const flows = {
        restore: () => put(at, name, 'RESTORED'),
        place: async () => {
          await at.removeEntry(name, { recursive: true });
          await put(await at.getDirectoryHandle(name, { create: true }), 'data', 'PLACED');
        },
        rotate: async () => {
          await (await at.getFileHandle(name)).move(at, `${name}.1`);
          await put(at, name, 'P1');
        },
      };
      return requestRelease(path, { reason }, flows[flow]).then(
        () => 'released',
        (err) => err.name
      );
    },
    { flow, path, reason }
  );
}

const FLOWS = [
  [
    'an integrity restore rewrites a file',
    'restore',
    '/os/rr/app.js',
    '/os/rr/app.js',
    'replace',
    'rw',
  ],
  [
    'the installer removes and places a package tree',
    'place',
    '/node_modules/rrpkg/data',
    '/node_modules/rrpkg',
    'remove',
    'rw',
  ],
  [
    'the page rotates a log',
    'rotate',
    '/var/log/slicc/rr-denials.log',
    '/var/log/slicc/rr-denials.log',
    'replace',
    'append',
  ],
];

test("bios through requestRelease: when an integrity restore rewrites a file, the installer replaces a package tree or the page rotates a log that a JS program in another tab holds open for writing, the page writes once both kernel tabs let go, and the program's next write and sync answer ESTALE instead of reaching the new bytes (#2676)", {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  const other = await peerTab(page);
  assert.deepEqual(await sh(other, HOLDER), ok('installed\n'));
  const got = [];
  for (const [i, [what, flow, file, path, reason, mode]] of FLOWS.entries()) {
    const dir = `/root/rr${i}`;
    const parent = file.slice(0, file.lastIndexOf('/'));
    assert.deepEqual(
      await sh(
        page,
        `rm -rf ${dir} ${parent} && mkdir -p ${dir} ${parent} && printf ORIGINAL > ${file} && echo ready`
      ),
      ok('ready\n')
    );
    await other.evaluate(
      ([f, d, m]) => {
        window.holding = window.kernel.run(['holder', f, d, m], { cwd: '/' });
      },
      [file, dir, mode]
    );
    await until(page, `${dir}/opened`);
    const answer = await released(page, flow, path, reason);
    await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/made`);
    const held = await other.evaluate(() => window.holding);
    assert.equal(held.status, 0, held.stderr);
    got.push({
      what,
      answer,
      old: await stored(page, `${dir}/closed`),
      at: await stored(page, flow === 'place' ? `${path}/data` : path),
      ...(flow === 'rotate' ? { rotated: await stored(page, `${path}.1`) } : {}),
    });
  }
  console.log(JSON.stringify(got));
  assert.deepEqual(got, [
    {
      what: FLOWS[0][0],
      answer: 'released',
      old: 'write=ESTALE close=ok',
      at: 'RESTORED',
    },
    {
      what: FLOWS[1][0],
      answer: 'released',
      old: 'write=ESTALE close=ok',
      at: 'PLACED',
    },
    {
      what: FLOWS[2][0],
      answer: 'released',
      old: 'write=ESTALE close=ok',
      at: 'P1',
      rotated: 'ORIGINALA1',
    },
  ]);
});

test('requestRelease in the page refuses with NoModificationAllowedError while a tab of an older kernel, one without the release marker, shares the root, and does not write (#2676)', {
  timeout: 300_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  const answer = await page.evaluate(async () => {
    const { requestRelease } = await import('/dist/index.js');
    const name = 'slicc-kernel-dirs:slicc-kernel:watch';
    let end;
    await new Promise((granted) => {
      void navigator.locks.request(`${name}:older-tab`, () => {
        granted();
        return new Promise((e) => {
          end = e;
        });
      });
    });
    let wrote = false;
    const got = await requestRelease('/os/rr-older', { reason: 'replace' }, async () => {
      wrote = true;
    }).then(
      () => 'released',
      (err) => err.name
    );
    end();
    return { got, wrote };
  });
  assert.deepEqual(answer, { got: 'NoModificationAllowedError', wrote: false });
});

const nap = (ms) => new Promise((r) => setTimeout(r, ms));

async function bootedDuring(asker, text, hold) {
  await asker.evaluate(
    ({ text }) => {
      window.step = Promise.withResolvers();
      window.inWrite = Promise.withResolvers();
      window.req = import('/dist/index.js').then(({ requestRelease }) =>
        requestRelease('/os/rrj/k', { reason: 'replace' }, async () => {
          window.inWrite.resolve();
          await window.step.promise;
          const root = await navigator.storage.getDirectory();
          const dir = await (await root.getDirectoryHandle('os')).getDirectoryHandle('rrj');
          const w = await (await dir.getFileHandle('k')).createWritable();
          await w.write(text);
          await w.close();
        }).then(
          () => 'released',
          (err) => err.name
        )
      );
    },
    { text }
  );
  await asker.evaluate(() => window.inWrite.promise);
  const late = await asker.tab();
  await late.goto('/');
  await late.until(() => typeof window.secondKernel === 'function');
  await kernelIn(late);
  const plain = await late.evaluate(() =>
    window.kernel.run(['bash', '-c', 'printf plain'], { cwd: '/' })
  );
  const started = Date.now();
  await late.evaluate(() => {
    window.readDone = false;
    window.reading = window.kernel.run(
      ['bash', '-c', 'IFS= read -r x < /os/rrj/k; printf "%s" "$x"'],
      {
        cwd: '/',
      }
    );
    window.reading.then(() => {
      window.readDone = true;
    });
  });
  while (Date.now() - started < hold && !(await late.evaluate(() => window.readDone)))
    await nap(50);
  const waited = Date.now() - started;
  const early = await late.evaluate(() => window.readDone);
  await asker.evaluate(() => window.step.resolve());
  const answer = await asker.evaluate(() => window.req);
  const read = await late.evaluate(() => window.reading);
  return {
    answer,
    plain: plain.stdout,
    early,
    read: read.stdout === '' && /busy/i.test(read.stderr) ? 'EBUSY' : read.stdout,
    waitedTheLease: waited >= 1900,
  };
}

test('requestRelease from a page while no kernel tab is open on the root: a kernel tab that boots while the page writes finishes booting and runs programs, and a read of the file there waits for the write and sees only the new bytes, or answers EBUSY after the lease (#2676)', {
  timeout: 300_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  assert.deepEqual(
    await sh(page, 'mkdir -p /os/rrj && printf ORIGINAL > /os/rrj/k && echo ready'),
    ok('ready\n')
  );
  const asker = await page.tab();
  await asker.goto('/');
  await asker.until(() => typeof window.secondKernel === 'function');
  await page.close();
  const tabs = () =>
    asker.evaluate(async () => {
      const held = (await navigator.locks.query()).held ?? [];
      const prefix = 'slicc-kernel-dirs:slicc-kernel:watch:';
      return held.filter((lock) => lock.name.startsWith(prefix)).length;
    });
  for (let i = 0; i < 100 && (await tabs()) > 0; i++) await nap(50);
  assert.equal(await tabs(), 0);
  const waits = await bootedDuring(asker, 'RESTORED', 300);
  const busy = await bootedDuring(asker, 'SECOND', 6000);
  assert.deepEqual(
    { waits, busy, at: await stored(asker, '/os/rrj/k') },
    {
      waits: {
        answer: 'released',
        plain: 'plain',
        early: false,
        read: 'RESTORED',
        waitedTheLease: false,
      },
      busy: {
        answer: 'released',
        plain: 'plain',
        early: true,
        read: 'EBUSY',
        waitedTheLease: true,
      },
      at: 'SECOND',
    }
  );
});

for (const holdFiles of [false, true])
  test(`requestRelease given the root a kernel was created with, a directory under the page's OPFS, asks that kernel's tabs${holdFiles ? ', and with holdFiles in both tabs ends the hold that refuses the page a direct write,' : ''} so its program's descriptor answers ESTALE after instead of writing into the page's new file`, {
    timeout: 300_000,
  }, async (t) => {
    const dir = holdFiles ? 'rr-sub-held' : 'rr-sub';
    const { page } = await booted(chrome, t, holdFiles ? { holdFiles: true } : {});
    const tab = await page.tab();
    await tab.goto('/');
    await tab.until(() => typeof window.secondKernel === 'function');
    const lines = HOLDER.split('\n');
    const source = lines.slice(
      lines.findIndex((l) => l.startsWith('cat >')) + 1,
      lines.indexOf('EOF')
    );
    await tab.evaluate(
      async ([main, name, hold]) => {
        const top = await navigator.storage.getDirectory();
        const sub = await top.getDirectoryHandle(name, { create: true });
        const put = async (path, text) => {
          const parts = path.split('/');
          const name = parts.pop();
          let at = sub;
          for (const part of parts) at = await at.getDirectoryHandle(part, { create: true });
          const w = await (await at.getFileHandle(name, { create: true })).createWritable();
          await w.write(text);
          await w.close();
        };
        await put(
          'node_modules/holder/package.json',
          JSON.stringify({
            name: 'holder',
            slicc: { commands: { holder: { abi: 'js', module: 'main.mjs' } } },
          })
        );
        await put('node_modules/holder/main.mjs', main);
        await put('rr/k', 'ORIGINAL');
        await window.secondKernel({ root: sub, ...(hold ? { holdFiles: true } : {}) }, 'kernel');
      },
      [source.join('\n'), dir, holdFiles]
    );
    await tab.evaluate(() => {
      window.holding = window.kernel.run(['holder', '/rr/k', '/rr', 'rw'], { cwd: '/' });
    });
    await until(page, `/${dir}/rr/opened`);
    const direct = await page.evaluate(async (name) => {
      const top = await navigator.storage.getDirectory();
      const sub = await top.getDirectoryHandle(name);
      const file = await (await sub.getDirectoryHandle('rr')).getFileHandle('k');
      try {
        await (await file.createWritable()).abort();
        return null;
      } catch (err) {
        return err.name;
      }
    }, dir);
    const answer = await page.evaluate(async (name) => {
      const { requestRelease } = await import('/dist/index.js');
      const top = await navigator.storage.getDirectory();
      const sub = await top.getDirectoryHandle(name);
      return requestRelease('/rr/k', { reason: 'replace', root: sub }, async () => {
        const file = await (await sub.getDirectoryHandle('rr')).getFileHandle('k');
        const w = await file.createWritable();
        await w.write('RESTORED');
        await w.close();
      }).then(
        () => 'released',
        (err) => err.name
      );
    }, dir);
    await page.evaluate((name) => window.opfs.write(`${name}/rr/made`, ''), dir);
    const held = await tab.evaluate(() => window.holding);
    assert.equal(held.status, 0, held.stderr);
    assert.deepEqual(
      {
        direct,
        answer,
        old: await stored(page, `/${dir}/rr/closed`),
        at: await stored(page, `/${dir}/rr/k`),
      },
      {
        direct: holdFiles ? 'NoModificationAllowedError' : null,
        answer: 'released',
        old: 'write=ESTALE close=ok',
        at: 'RESTORED',
      }
    );
  });
