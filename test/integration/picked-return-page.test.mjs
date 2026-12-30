import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage } from './kernel.mjs';
import { KB, PACKAGE, PROGRAMS, SAID } from './picked-return-programs.mjs';

const chrome = await launch();
after(() => chrome.close());

const NAMES = ['js', 'python', 'shell'];

test('a picked folder comes back after a save that took 50 seconds, and programs that had files open there hear of what was lost and go on (#3144)', {
  timeout: 300_000,
}, async (t) => {
  const { page, bash } = await booted(chrome, t, {
    worker: '/slow-flush-worker.js?ms=50000&name=slow',
  });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await bash(`mkdir -p ${KB}`, { cwd: '/' });
  await page.evaluate(
    async (files, at, names) => {
      const { kernel, opfs } = window;
      for (const [name, text] of Object.entries(files))
        await opfs.write(`node_modules/jw/${name}`, text);
      for (const name of names) await opfs.write(`kb/${name}`, 'old');
      await kernel.mount({ type: 'fsa', source: 'none', target: at });
      const root = await navigator.storage.getDirectory();
      await kernel.insert(at, await root.getDirectoryHandle('kb'));
      window.state = async () => (await kernel.mounts()).find((m) => m.target === at).state;
      window.flags = async (kind) =>
        (await opfs.list('tmp')).filter((name) => name.startsWith(kind)).length === names.length;
    },
    PACKAGE,
    KB,
    NAMES
  );
  await page.evaluate(
    (programs) => {
      const run = async ([name, argv]) => [name, await window.kernel.run(argv, { cwd: '/' })];
      void Promise.all(programs.map(run)).then((all) => {
        window.ended = all;
      });
    },
    NAMES.map((name) => [name, PROGRAMS[name]])
  );
  await page.until(() => window.flags('ready-'));
  await page.evaluate((at) => {
    void window.kernel.run(['bash', '-c', `echo slow > ${at}/slow`], { cwd: '/' });
  }, KB);
  await page.until(async () => (await window.state()) === 'failed');
  await bash('> /tmp/gone', { cwd: '/' });
  await page.until(() => window.flags('told-'));
  assert.equal(await page.evaluate(() => window.state()), 'failed');
  await page.until(async () => (await window.state()) === 'ok');
  await bash('> /tmp/back', { cwd: '/' });
  await page.until(() => window.ended !== undefined);
  for (const [name, { status, stdout, stderr }] of await page.evaluate(() => window.ended)) {
    assert.deepEqual({ name, status, stdout }, { name, status: 0, stdout: SAID[name] }, stderr);
    assert.equal(await page.evaluate((n) => window.opfs.read(`kb/${n}`), name), 'again');
  }
});
