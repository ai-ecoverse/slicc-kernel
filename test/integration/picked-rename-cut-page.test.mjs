import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = { '1.md': 'one', '2.md': 'two', '3.md': 'three' };
const TARGET = '/mnt/kb';
const stopAfterOne = (step) => `/cut-rename-worker.js?step=${step}&after=1`;

const folder = (page, name) =>
  page.evaluate(async (dir) => {
    if (!(await window.opfs.exists(dir))) return null;
    const names = await window.opfs.list(dir);
    const texts = await Promise.all(names.map((each) => window.opfs.read(`${dir}/${each}`)));
    return Object.fromEntries(names.map((each, i) => [each, texts[i]]));
  }, `picked/${name}`);

const mount = (page, source = 'none') =>
  page.evaluate((spec) => window.kernel.mount(spec), { type: 'fsa', source, target: TARGET });

const bash = (page, script) =>
  page.evaluate((line) => window.kernel.run(['bash', '-c', line], { cwd: '/' }), script);

async function renaming(t, held, until) {
  const { page } = await booted(chrome, t, { worker: held });
  await page.evaluate(async (files) => {
    for (const [name, text] of Object.entries(files))
      await window.opfs.write(`picked/a/${name}`, text);
  }, FILES);
  assert.equal((await bash(page, `mkdir -p ${TARGET}`)).status, 0);
  const { source } = await mount(page);
  await page.evaluate(() => window.insertPending(0));
  await page.evaluate((dir) => {
    void window.kernel.run(['mv', `${dir}/a`, `${dir}/b`], { cwd: '/' });
  }, TARGET);
  await page.until(until);
  return { page, source };
}

const copying = async () => {
  if (!(await window.opfs.exists('picked/b'))) return false;
  const names = await window.opfs.list('picked/b');
  const texts = await Promise.all(names.map((name) => window.opfs.read(`picked/b/${name}`)));
  return names.length === 2 && texts.filter((text) => text === '').length === 1;
};
const removing = async () =>
  (await window.opfs.exists('picked/b')) &&
  (await window.opfs.list('picked/b')).length === 3 &&
  (await window.opfs.list('picked/a')).length === 2;

async function half(page) {
  const copy = await folder(page, 'b');
  const [empty] = Object.keys(copy).filter((name) => copy[name] === '');
  const [whole] = Object.keys(copy).filter((name) => copy[name] !== '');
  assert.deepEqual(copy, { [empty]: '', [whole]: FILES[whole] });
  return { empty, whole };
}

for (const [when, held, until, gone, whole] of [
  ['while it copies is undone', stopAfterOne('write'), copying, 'b', 'a'],
  ['while it removes the old folder is finished', stopAfterOne('remove'), removing, 'a', 'b'],
])
  test(`Chrome: a folder rename in a picked folder that a reload cuts off ${when} when the folder is mounted again (#3007)`, async (t) => {
    const { page, source } = await renaming(t, held, until);
    await page.reload();
    await page.until(() => typeof window.boot === 'function');
    await page.evaluate(() => window.boot());
    assert.equal((await mount(page, source)).state, 'ok');
    const look = await bash(page, `cd ${TARGET}; ls -d ${gone} || ls; cat ${whole}/*`);
    assert.deepEqual(look.stdout, `${whole}\nonetwothree`);
    assert.deepEqual(await folder(page, whole), FILES);
    assert.equal(await folder(page, gone), null);
    const [mounted] = (await page.evaluate(() => window.kernel.mounts())).filter(
      ({ target }) => target === TARGET
    );
    assert.deepEqual([mounted.state, mounted.leftRenames], ['ok', undefined]);
    assert.deepEqual(page.errors, []);
  });

test('Chrome: a cut-off folder rename whose copy somebody changed leaves both folders, and kernel.mounts() names them (#3007)', async (t) => {
  const { page, source } = await renaming(t, stopAfterOne('write'), copying);
  await page.reload();
  await page.until(() => typeof window.boot === 'function');
  const { empty, whole } = await half(page);
  await page.evaluate((name) => window.opfs.write(`picked/b/${name}`, 'changed'), whole);
  await page.evaluate(() => window.boot());
  await mount(page, source);
  assert.equal((await bash(page, `cat ${TARGET}/b/${whole}`)).stdout, 'changed');
  assert.deepEqual(await folder(page, 'a'), FILES);
  assert.deepEqual(await folder(page, 'b'), { [whole]: 'changed', [empty]: '' });
  const mounts = await page.evaluate(() => window.kernel.mounts());
  assert.deepEqual(mounts.find(({ target }) => target === TARGET).leftRenames, [
    { from: `${TARGET}/a`, to: `${TARGET}/b`, left: [`${TARGET}/a`, `${TARGET}/b`] },
  ]);
});

test('Chrome: a second tab leaves a folder rename alone that another tab still does, and undoes it once that tab is gone (#3007)', async (t) => {
  const { page } = await renaming(t, stopAfterOne('write'), copying);
  const other = await page.tab();
  await other.goto('/');
  await other.until(() => typeof window.boot === 'function');
  await other.evaluate(() => window.boot());
  await mount(other);
  await other.evaluate(() => window.insertPending(0));
  const busy = await bash(other, `cat ${TARGET}/a/1.md`);
  assert.match(busy.stderr, /Device or resource busy|Resource busy/);
  await half(other);
  await page.close();
  await other.until(async () => !(await window.opfs.exists('picked/b')));
  assert.equal((await bash(other, `cat ${TARGET}/a/*`)).stdout, 'onetwothree');
  assert.deepEqual(await folder(other, 'a'), FILES);
});

async function dropped(page, paths) {
  await page.evaluate(() => {
    window.drops = new Promise((resolve, reject) => {
      addEventListener('dragover', (event) => event.preventDefault());
      addEventListener('drop', (event) => {
        event.preventDefault();
        const items = [...event.dataTransfer.items];
        Promise.all(items.map((item) => item.getAsFileSystemHandle())).then((handles) => {
          window.handles = handles;
          resolve(handles.map(({ kind }) => kind));
        }, reject);
      });
    });
    window.drops.catch(() => {});
  });
  const data = { items: [], files: paths, dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'])
    await page.send('Input.dispatchDragEvent', { type, x: 50, y: 50, data });
  return page.evaluate(() => window.drops);
}

test('Chrome: a stored folder on the computer is recognised before the page has permission for it again (#3007)', async (t) => {
  const top = await mkdtemp(join(tmpdir(), 'slicc-picked-'));
  t.after(() => rm(top, { recursive: true, force: true }));
  for (const name of ['kb/in', 'else']) await mkdir(join(top, name), { recursive: true });
  const page = await chrome.page(t);
  await page.goto('/');
  assert.deepEqual(await dropped(page, [join(top, 'kb'), join(top, 'kb/in')]), [
    'directory',
    'directory',
  ]);
  const database = () =>
    new Promise((resolve, reject) => {
      const request = indexedDB.open('dropped', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('handles');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  await page.evaluate(async (open) => {
    const db = await new Function(`return (${open})()`)();
    const tx = db.transaction('handles', 'readwrite');
    tx.objectStore('handles').put(window.handles, 'all');
    await new Promise((resolve) => {
      tx.oncomplete = resolve;
    });
    db.close();
  }, database.toString());
  await page.reload();
  await dropped(page, [join(top, 'kb'), join(top, 'else')]);
  const seen = await page.evaluate(async (open) => {
    const db = await new Function(`return (${open})()`)();
    const request = db.transaction('handles').objectStore('handles').get('all');
    await new Promise((resolve) => {
      request.onsuccess = resolve;
    });
    const [kb, inside] = request.result;
    const [again, other] = window.handles;
    return {
      permission: await inside.queryPermission({ mode: 'readwrite' }),
      same: await again.isSameEntry(kb),
      below: await again.resolve(inside),
      above: await inside.resolve(again),
      other: [await other.isSameEntry(kb), await other.resolve(kb), await kb.resolve(other)],
    };
  }, database.toString());
  assert.deepEqual(seen, {
    permission: 'prompt',
    same: true,
    below: ['in'],
    above: null,
    other: [false, null, null],
  });
});
