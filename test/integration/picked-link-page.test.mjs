import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { dropped } from './dropped-folder.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const CHECKS_LINKS = 161;
const version = (page) =>
  page.evaluate(() => Number(navigator.userAgent.match(/Chrome\/(\d+)/)[1]));

test('Chrome: a folder in a folder on the computer that becomes a link is not followed, also with a handle from before', async (t) => {
  const top = await mkdtemp(join(tmpdir(), 'slicc-picked-link-'));
  t.after(() => rm(top, { recursive: true, force: true }));
  for (const [name, text] of [
    ['kb/a', 'mine'],
    ['other', 'theirs'],
  ]) {
    await mkdir(join(top, name), { recursive: true });
    await writeFile(join(top, name, 'f'), text);
  }
  const page = await chrome.page(t);
  await page.goto('/');
  const chromeVersion = await version(page);
  if (chromeVersion < CHECKS_LINKS)
    return t.skip(`Chrome ${chromeVersion} checks only the last name of a path`);
  assert.deepEqual(await dropped(page, [join(top, 'kb')]), ['directory']);
  const look = () =>
    page.evaluate(async () => {
      const [kb] = window.handles;
      window.before ??= await kb.getDirectoryHandle('a');
      window.file ??= await window.before.getFileHandle('f');
      const said = (work) => work.then(String, (err) => err.name);
      const text = async (file) => (await (await file).getFile()).text();
      return {
        folder: await said(kb.getDirectoryHandle('a').then(({ name }) => name)),
        'file in the folder from before': await said(text(window.before.getFileHandle('f'))),
        'file from before': await said(text(window.file)),
        names: await said(Array.fromAsync(window.before.keys()).then((names) => names.join())),
      };
    });
  assert.deepEqual(await look(), {
    folder: 'a',
    'file in the folder from before': 'mine',
    'file from before': 'mine',
    names: 'f',
  });
  await rename(join(top, 'kb/a'), join(top, 'kb/b'));
  await symlink('../other', join(top, 'kb/a'));
  const { names, ...rest } = await look();
  assert.deepEqual(rest, {
    folder: 'NotFoundError',
    'file in the folder from before': 'NotFoundError',
    'file from before': 'NotFoundError',
  });
  assert.ok(['', 'NotFoundError'].includes(names), names);
});

test('Chrome: a mounted picked folder says that it follows links only in a Chrome that does not check every name', async (t) => {
  const { page } = await booted(chrome, t);
  await page.evaluate(() => window.kernel.run(['mkdir', '-p', '/mnt/kb', '/mnt/t'], { cwd: '/' }));
  await page.evaluate(async () => {
    await window.kernel.mount({ type: 'fsa', source: 'none', target: '/mnt/kb' });
    await window.kernel.mount({ type: 'tmpfs', source: 'none', target: '/mnt/t' });
  });
  const old = (await version(page)) < CHECKS_LINKS;
  const mounts = await page.evaluate(() => window.kernel.mounts());
  assert.deepEqual(mounts.map(({ target, followsLinks }) => [target, followsLinks]).sort(), [
    ['/mnt/kb', old ? true : undefined],
    ['/mnt/t', undefined],
  ]);
});
