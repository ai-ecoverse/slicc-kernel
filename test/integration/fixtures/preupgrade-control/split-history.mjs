import { put, read } from './control.mjs';

function check(scope) {
  if (!/^cutover-fixture-[\da-f-]+$/.test(scope)) throw Error('disposable split fixture required');
}
export async function roots(scope, create = false) {
  check(scope);
  const base = await (await navigator.storage.getDirectory()).getDirectoryHandle(scope, { create });
  return {
    root: await base.getDirectoryHandle('backing', { create }),
    sink: await base.getDirectoryHandle('export', { create }),
  };
}
export async function interrupt(scope) {
  const { root } = await roots(scope, true),
    source = await root.getDirectoryHandle('old', { create: true }),
    { createKernel, attachKernel } = await import('/release/index.js'),
    { writeMetadata } = await import('/release/meta.js');
  await put(source, 'a', 'A');
  await put(source, 'b', 'B');
  await writeMetadata(
    root,
    [
      { path: '/old/a', mode: 0o640 },
      { path: '/old/b', mode: 0o604 },
    ],
    { metadata: scope }
  );
  const worker = new URL('/control/split-worker.mjs', location.href);
  worker.searchParams.set('scope', scope);
  const heard = new BroadcastChannel('split-after-move:' + scope),
    cut = Promise.withResolvers();
  heard.onmessage = (e) => cut.resolve(e.data.moved);
  const kernel = await createKernel({
    root,
    metadata: scope,
    media: false,
    ca: false,
    users: 'off',
    worker,
  });
  try {
    const client = await attachKernel(await kernel.connect()),
      move = client.fs.rename('/old', '/new');
    return await Promise.race([
      cut.promise,
      move.then(() => {
        throw Error('historical rename finished without the native transfer barrier');
      }),
    ]);
  } finally {
    kernel.terminate();
    heard.close();
  }
}
export async function rows(scope) {
  check(scope);
  const db = await new Promise((ok, no) => {
    const req = indexedDB.open(scope, 1);
    req.onupgradeneeded = () => req.transaction.abort();
    req.onsuccess = () => ok(req.result);
    req.onerror = () => no(req.error);
  });
  try {
    return await new Promise((ok, no) => {
      const tx = db.transaction('entries', 'readonly'),
        req = tx.objectStore('entries').getAll();
      tx.oncomplete = () => ok(req.result);
      tx.onabort = () => no(tx.error);
    });
  } finally {
    db.close();
  }
}
export async function tree(dir) {
  const entries = [];
  for await (const child of dir.values())
    entries.push([
      child.name,
      child.kind,
      child.kind === 'directory' ? await tree(child) : await read(dir, child.name),
    ]);
  return entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
export async function oldState(scope) {
  const { root } = await roots(scope),
    list = await rows(scope);
  return {
    tree: await tree(root),
    metadata: list,
    records: list.filter((r) => r.rename && r.path.startsWith('/.slicc-renames/')),
  };
}
export async function reader(scope) {
  const { root } = await roots(scope);
  return { root, meta: { all: () => rows(scope) } };
}
