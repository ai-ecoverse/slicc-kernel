import { put, read } from './control.mjs';

function fixture(name) {
  if (!/^cutover-fixture-[\da-f-]+(?:-alias|-sibling)?$/.test(name))
    throw Error('disposable fixture required');
}
export async function root(name, create = false) {
  fixture(name);
  return (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create });
}
async function database(scope, version, create = false) {
  fixture(scope);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(scope, version);
    req.onupgradeneeded = () => {
      if (!create || req.transaction.db.version !== 1) {
        req.transaction.abort();
        return;
      }
      const store = req.result.createObjectStore('entries', { keyPath: 'path' });
      store.createIndex('dir', 'dir');
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
}
export async function seed(scope, value, mode) {
  const tree = await root(scope, true);
  await put(tree, 'probe', value);
  const db = await database(scope, 1, true);
  try {
    await new Promise((ok, no) => {
      const tx = db.transaction('entries', 'readwrite');
      tx.oncomplete = ok;
      tx.onabort = () => no(tx.error);
      tx.objectStore('entries').add({ path: '/probe', mode });
    });
  } finally {
    db.close();
  }
}
export async function snapshot(scope, version = 1) {
  const tree = await root(scope),
    db = await database(scope, version);
  try {
    const rows = await new Promise((ok, no) => {
      const tx = db.transaction('entries'),
        req = tx.objectStore('entries').getAll();
      tx.oncomplete = () => ok(req.result);
      tx.onabort = () => no(tx.error);
    });
    return { version: db.version, bytes: await read(tree, 'probe'), rows };
  } finally {
    db.close();
  }
}
export async function lateWrite(scope, kind, value) {
  fixture(scope);
  if (!['exact', 'alias', 'volatile', 'parent'].includes(kind))
    throw Error('unknown fixture writer');
  const { createKernel, attachKernel } = await import('/release/index.js');
  const metadata = kind === 'exact' ? scope : kind === 'volatile' ? false : scope + '-alias',
    dir = kind === 'parent' ? await navigator.storage.getDirectory() : await root(scope),
    path = kind === 'parent' ? '/' + scope + '/probe' : '/probe';
  const kernel = await createKernel({ root: dir, metadata, media: false, ca: false, users: 'off' });
  try {
    const client = await attachKernel(await kernel.connect());
    await client.fs.writeFile(path, value);
    return await client.fs.readText(path);
  } finally {
    kernel.terminate();
  }
}
