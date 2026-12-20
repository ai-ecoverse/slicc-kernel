import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const HOLDER = (dir) =>
  `exec 3<>${dir}/real/k; printf HELD-1 >&3; : > ${dir}/opened; until [ -e ${dir}/made ]; do :; done; printf H2 >&3 2>/dev/null; w=$?; exec 3>&-; printf write=$w > ${dir}/closed`;

test('in the page, when the page removes a file bash holds open and a program then copies onto that name exclusively through a symlinked parent or makes it with set -C, the new file keeps its bytes and the old descriptor writes nowhere; without the removal the copy fails with EEXIST (#2675)', {
  timeout: 300_000,
}, async (t) => {
  const { page, bash } = await booted(chrome, t);
  await page.evaluate(
    (n) => window.copyTree('fixtures/copytest/', 'node_modules/copytest/', n),
    ['package.json', 'bin/copytest.wasm']
  );
  const stored = (path) =>
    page.evaluate(
      async (p) => ((await window.opfs.exists(p)) ? window.opfs.read(p) : 'absent'),
      path.slice(1)
    );
  const rows = [
    ['none', `copytest copy SRC ALIAS 644 1`],
    ['outside', `copytest copy SRC ALIAS 644 1`],
    ['outside', `set -C; printf NEWFILE-SH > REAL && echo "create REAL: ok"`],
  ];
  const got = [];
  for (const [i, [removal, script]] of rows.entries()) {
    const dir = `/home/xrp${i}`;
    const setup = await bash(
      `rm -rf ${dir} && mkdir -p ${dir}/real && ln -s ${dir}/real ${dir}/alias && printf COPIED-BYTES > ${dir}/src && printf ORIGINAL > ${dir}/real/k`,
      { cwd: '/' }
    );
    assert.equal(setup.status, 0, setup.stderr);
    await page.evaluate((s) => {
      window.holding = window.kernel.run(['bash', '-c', s], { cwd: '/' });
    }, HOLDER(dir));
    while ((await stored(`${dir}/opened`)) === 'absent')
      await new Promise((resolve) => setTimeout(resolve, 10));
    if (removal === 'outside')
      await page.evaluate(
        async (parts) => {
          let at = await navigator.storage.getDirectory();
          for (const part of parts) at = await at.getDirectoryHandle(part);
          await at.removeEntry('k');
        },
        `${dir.slice(1)}/real`.split('/')
      );
    const made = await bash(
      script
        .replaceAll('SRC', `${dir}/src`)
        .replaceAll('ALIAS', `${dir}/alias/k`)
        .replaceAll('REAL', `${dir}/real/k`),
      { cwd: '/' }
    );
    const afterCreate = await stored(`${dir}/real/k`);
    await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/made`);
    const held = await page.evaluate(() => window.holding);
    assert.equal(held.status, 0, held.stderr);
    got.push({
      removal,
      made: `${made.stdout}${made.stderr}`.trim().split('\n').at(-1).replace(`${dir}/`, ''),
      afterCreate,
      afterClose: await stored(`${dir}/real/k`),
      old: await stored(`${dir}/closed`),
    });
  }
  console.log(JSON.stringify(got));
  assert.deepEqual(got, [
    {
      removal: 'none',
      made: 'copy alias/k: File exists',
      afterCreate: 'HELD-1AL',
      afterClose: 'HELD-1H2',
      old: 'write=0',
    },
    {
      removal: 'outside',
      made: 'copy alias/k: ok',
      afterCreate: 'COPIED-BYTES',
      afterClose: 'COPIED-BYTES',
      old: 'write=1',
    },
    {
      removal: 'outside',
      made: 'create real/k: ok',
      afterCreate: 'NEWFILE-SH',
      afterClose: 'NEWFILE-SH',
      old: 'write=1',
    },
  ]);
});

const LATER = (dir) =>
  `exec 3<>${dir}/real/k; printf HELD-1 >&3; : > ${dir}/opened; until [ -e ${dir}/go ]; do :; done; printf LATE >&3 2>/dev/null; exec 3>&-; : > ${dir}/wrote`;

const READER = (dir) =>
  `exec 4<${dir}/real/k; : > ${dir}/reading; until [ -e ${dir}/wrote ]; do :; done; printf "%s" "$(cat <&4)" > ${dir}/seen; exec 4<&-`;

test('in the page, after the page removes a file bash holds open and a program copies onto that name exclusively, an rm of the new file does not hand the old descriptor to it: a descriptor on the new file still reads its bytes after the old one writes; without the removal the copy fails and both descriptors share one file (#2675)', {
  timeout: 300_000,
}, async (t) => {
  const { page, bash } = await booted(chrome, t);
  await page.evaluate(
    (n) => window.copyTree('fixtures/copytest/', 'node_modules/copytest/', n),
    ['package.json', 'bin/copytest.wasm']
  );
  const stored = (path) =>
    page.evaluate(
      async (p) => ((await window.opfs.exists(p)) ? window.opfs.read(p) : 'absent'),
      path.slice(1)
    );
  const until = async (path) => {
    while ((await stored(path)) === 'absent') await new Promise((r) => setTimeout(r, 10));
  };
  const got = [];
  for (const [i, removal] of ['none', 'outside'].entries()) {
    const dir = `/home/xrl${i}`;
    const setup = await bash(
      `rm -rf ${dir} && mkdir -p ${dir}/real && ln -s ${dir}/real ${dir}/alias && printf COPIED-BYTES > ${dir}/src && printf ORIGINAL > ${dir}/real/k`,
      { cwd: '/' }
    );
    assert.equal(setup.status, 0, setup.stderr);
    await page.evaluate((s) => {
      window.holding = window.kernel.run(['bash', '-c', s], { cwd: '/' });
    }, LATER(dir));
    await until(`${dir}/opened`);
    if (removal === 'outside')
      await page.evaluate(
        async (parts) => {
          let at = await navigator.storage.getDirectory();
          for (const part of parts) at = await at.getDirectoryHandle(part);
          await at.removeEntry('k');
        },
        `${dir.slice(1)}/real`.split('/')
      );
    const made = await bash(`copytest copy ${dir}/src ${dir}/alias/k 644 1`, { cwd: '/' });
    await page.evaluate((s) => {
      window.reading = window.kernel.run(['bash', '-c', s], { cwd: '/' });
    }, READER(dir));
    await until(`${dir}/reading`);
    const rm = await bash(`rm ${dir}/real/k`, { cwd: '/' });
    assert.equal(rm.status, 0, rm.stderr);
    await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/go`);
    const held = await page.evaluate(() => window.holding);
    assert.equal(held.status, 0, held.stderr);
    const read = await page.evaluate(() => window.reading);
    assert.equal(read.status, 0, read.stderr);
    got.push({
      removal,
      made: made.stdout.trim().replace(`${dir}/`, ''),
      seen: await stored(`${dir}/seen`),
      atK: await stored(`${dir}/real/k`),
    });
  }
  console.log(JSON.stringify(got));
  assert.deepEqual(got, [
    { removal: 'none', made: 'copy alias/k: File exists', seen: 'HELD-1LATE', atK: 'absent' },
    { removal: 'outside', made: 'copy alias/k: ok', seen: 'COPIED-BYTES', atK: 'absent' },
  ]);
});
