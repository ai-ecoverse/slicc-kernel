import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 12;

const start = (page) =>
  page.evaluate(async () => {
    window.kernel.terminate();
    const worker = new URL('/rename/hold-move-worker.js', location.href);
    await window.secondKernel({ users: 'enforce', worker }, 'kernel');
    for (const name of ['alice', 'bob'])
      if (!(await window.kernel.users.list()).some((user) => user.name === name))
        await window.kernel.users.add({ name });
  });

const holdMoves = async (page) => {
  await page.evaluate(() => {
    window.steps = new Set();
    window.channel = new BroadcastChannel('hold-move');
    window.channel.onmessage = ({ data }) => window.steps.add(data);
    window.channel.postMessage('hold');
  });
  await page.until(() => window.steps.has('holding'));
};

for (const [target, existing] of [
  ['a new name', false],
  ["bob's empty folder", true],
])
  test(`in OPFS a folder renamed to ${target} while its metadata has no room stays its owner's, and the next start finishes it`, {
    timeout: 300_000,
  }, async (t) => {
    const { page } = await booted(chrome, t);
    await installPackage(page, 'wasm-coreutils');
    await start(page);
    const as = (user, script) =>
      page.evaluate(
        (s, u) => window.kernel.run(['bash', '-c', s], { cwd: '/srv', user: u }),
        script,
        user
      );
    const made = await page.evaluate(() =>
      window.kernel.run(['bash', '-c', 'rm -rf /srv && mkdir -m 777 /srv'], { cwd: '/' })
    );
    assert.deepEqual(made, ok());
    assert.deepEqual(
      await as(
        'alice',
        `mkdir -m 700 old && mkdir -m 755 old/open && mkdir -m 700 old/open/private &&
         for i in $(seq ${FILES}); do echo secret > old/key$i; echo secret > old/open/private/key$i; done`
      ),
      ok()
    );
    if (existing) assert.deepEqual(await as('bob', 'mkdir -m 777 new'), ok());

    await holdMoves(page);
    await page.evaluate(
      (argv) => {
        window.moved = window.kernel.run(argv, { cwd: '/srv', user: 'alice' });
      },
      ['mv', ...(existing ? ['-T'] : []), 'old', 'new']
    );
    await page.until(() => window.steps.has('moving'));
    const moved = await page.evaluate(() => {
      window.channel.postMessage('fill');
      return window.moved;
    });
    t.diagnostic(JSON.stringify(moved));
    assert.equal(moved.status, 1);
    assert.match(moved.stderr, /No space left on device/);

    const left = (await page.evaluate(() => window.opfs.list('srv'))).filter(
      (name) => name !== 'old' && name !== 'new'
    );
    assert.equal(left.length, existing ? 1 : 0);
    const at = left[0] ?? 'new';
    assert.deepEqual(await page.evaluate((path) => window.opfs.list(path), 'srv/old'), ['open']);
    const look = (name) =>
      `stat -c '%U %a' ${name} ${name}/open ${name}/open/private; cat ${name}/key* ${name}/open/private/key* | wc -l`;
    const kept = ok(`alice 700\nalice 755\nalice 700\n${2 * FILES}\n`);
    assert.deepEqual(await as('alice', look(at)), kept);
    const bob = await as('bob', `cat ${at}/key1 ${at}/open/private/key1; ls ${at}`);
    assert.equal(bob.stdout, '');
    assert.equal(bob.stderr.match(/Permission denied/g)?.length, 3, bob.stderr);

    await start(page);
    assert.deepEqual(await as('alice', look('new')), kept);
    assert.deepEqual(await as('alice', 'ls -A'), ok('new\n'));
  });

for (const [target, existing] of [
  ['a new name', false],
  ["bob's empty folder", true],
])
  test(`in OPFS a folder with a private file of bob's, renamed to ${target} with little room for metadata, is closed to its owner until the next start finishes it`, {
    timeout: 300_000,
  }, async (t) => {
    const { page } = await booted(chrome, t);
    await installPackage(page, 'wasm-coreutils');
    await start(page);
    const as = (user, script) =>
      page.evaluate(
        (s, u) => window.kernel.run(['bash', '-c', s], { cwd: '/srv', user: u }),
        script,
        user
      );
    const made = await page.evaluate(() =>
      window.kernel.run(['bash', '-c', 'rm -rf /srv && mkdir -m 777 /srv'], { cwd: '/' })
    );
    assert.deepEqual(made, ok());
    const mine = `mkdir -m 755 old && mkdir -m 777 old/open &&
      for i in $(seq ${FILES}); do echo mine > old/key$i; done && chmod 600 old/key*`;
    assert.deepEqual(await as('alice', mine), ok());
    const theirs = 'echo secret > old/open/bobs && chmod 600 old/open/bobs';
    assert.deepEqual(await as('bob', theirs), ok());
    if (existing) assert.deepEqual(await as('bob', 'mkdir -m 777 new'), ok());

    await holdMoves(page);
    await page.evaluate(() => window.channel.postMessage('tighten'));
    await page.until(() => window.steps.has('tight'));
    await page.evaluate(
      (argv) => {
        window.moved = window.kernel.run(argv, { cwd: '/srv', user: 'alice' });
      },
      ['mv', ...(existing ? ['-T'] : []), 'old', 'new']
    );
    await page.until(() => window.steps.has('moving'));
    const moved = await page.evaluate(() => {
      window.channel.postMessage('fill');
      return window.moved;
    });
    t.diagnostic(JSON.stringify(moved));
    assert.equal(moved.status, 1);

    const left = (await page.evaluate(() => window.opfs.list('srv'))).filter(
      (name) => name !== 'old' && name !== 'new'
    );
    assert.equal(left.length, existing ? 1 : 0);
    const at = left[0] ?? 'new';
    const list = (path) => page.evaluate((p) => window.opfs.list(p), `srv/${path}`);
    const text = (path) => page.evaluate((p) => window.opfs.read(p), `srv/${path}`);
    const keys = Array.from({ length: FILES }, (_, i) => `key${i + 1}`);
    assert.deepEqual(await list('old'), ['open']);
    assert.deepEqual(await list('old/open'), []);
    assert.deepEqual(await list(at), [...keys, 'open'].sort());
    assert.deepEqual(await list(`${at}/open`), ['bobs']);
    assert.equal(await text(`${at}/open/bobs`), 'secret\n');
    assert.equal(await text(`${at}/key1`), 'mine\n');
    for (const user of ['alice', 'bob']) {
      assert.deepEqual(await as(user, `stat -c '%U %a' ${at}`), ok('root 700\n'));
      const read = await as(user, `cat ${at}/open/bobs ${at}/key1; ls ${at}`);
      assert.equal(read.stdout, '', user);
      assert.equal(read.stderr.match(/Permission denied/g)?.length, 3, read.stderr);
    }

    await start(page);
    const look = "stat -c '%U %a' new new/key1 new/open/bobs; ls -A";
    assert.deepEqual(await as('alice', look), ok('alice 755\nalice 600\nbob 600\nnew\n'));
    assert.deepEqual(await as('bob', 'cat new/open/bobs'), ok('secret\n'));
    const alice = await as('alice', 'cat new/open/bobs');
    assert.equal(alice.stdout, '');
    assert.match(alice.stderr, /Permission denied/);
    const said = existing
      ? "mv: cannot overwrite 'new': No space left on device\n"
      : "mv: cannot stat 'new/old': Permission denied\n";
    assert.equal(moved.stderr, said);
  });

for (const [target, existing] of [
  ['a new name stays where it was', false],
  ["the name of bob's file stays its owner's, and the next start finishes it", true],
])
  test(`in OPFS a file renamed while its metadata has no room to ${target}`, {
    timeout: 300_000,
  }, async (t) => {
    const { page } = await booted(chrome, t);
    await installPackage(page, 'wasm-coreutils');
    await start(page);
    const as = (user, script) =>
      page.evaluate(
        (s, u) => window.kernel.run(['bash', '-c', s], { cwd: '/srv', user: u }),
        script,
        user
      );
    const made = await page.evaluate(() =>
      window.kernel.run(['bash', '-c', 'rm -rf /srv && mkdir -m 777 /srv'], { cwd: '/' })
    );
    assert.deepEqual(made, ok());
    const { stdout: ino } = await as(
      'alice',
      'echo secret > old && chmod 600 old && stat -c %i old'
    );
    if (existing) assert.deepEqual(await as('bob', 'echo public > new'), ok());

    await holdMoves(page);
    await page.evaluate(() => {
      window.moved = window.kernel.run(['mv', 'old', 'new'], { cwd: '/srv', user: 'alice' });
    });
    await page.until(() => window.steps.has('moving'));
    const moved = await page.evaluate(() => {
      window.channel.postMessage('fill');
      return window.moved;
    });
    assert.equal(moved.status, 1);
    assert.match(moved.stderr, /No space left on device/);

    const at = existing ? 'new' : 'old';
    assert.deepEqual(await page.evaluate(() => window.opfs.list('srv')), [at]);
    const look = "stat -c '%n %U %a' *; cat *";
    const kept = ok(`${at} alice 600\nsecret\n`);
    assert.deepEqual(await as('alice', look), kept);
    const bob = await as('bob', 'cat *');
    assert.equal(bob.stdout, '');
    assert.match(bob.stderr, /Permission denied/);

    await start(page);
    assert.deepEqual(await as('alice', look), kept);
    assert.deepEqual(await as('alice', 'stat -c %i *'), ok(ino));
  });
