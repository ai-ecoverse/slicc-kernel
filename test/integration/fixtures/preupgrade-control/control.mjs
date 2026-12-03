export async function setup(scope) {
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(scope, {
    create: true,
  });
  const channel = new BroadcastChannel('cutover-control:' + scope),
    barrier = Promise.withResolvers();
  const phases = ['actor-ready'];
  channel.onmessage = ({ data }) => {
    if (data.phase) phases.push(data.phase);
    if (data.held) {
      phases.push(data.held);
      barrier.resolve(data.held);
    }
  };
  return { root, channel, barrier, phases };
}
export async function startOld(root, scope, mode) {
  const old = await import('/release/index.js'),
    url = new URL('/control/release-worker.mjs', location.href);
  url.searchParams.set('scope', scope);
  url.searchParams.set('mode', mode);
  return old.createKernel({
    root,
    metadata: scope,
    ca: false,
    media: false,
    users: 'off',
    worker: url,
  });
}
export async function put(root, name, value) {
  const f = await root.getFileHandle(name, { create: true }),
    w = await f.createWritable();
  await w.write(value);
  await w.close();
}
export const read = async (root, name) =>
  await (await (await root.getFileHandle(name)).getFile()).text();
export async function assess(scope, managedWorkers) {
  const query = await navigator.locks.query();
  const present = [...(query.held ?? []), ...(query.pending ?? [])].some((l) =>
    l.name?.startsWith('slicc-kernel-dirs:' + scope + ':watch:')
  );
  if (present || managedWorkers?.size) return 'close-other-tabs';
  return managedWorkers ? 'eligible-in-this-isolated-fixture' : 'cutover-unavailable';
}
export async function versionOnlyControl(name) {
  if (
    !name.startsWith('cutover-fixture-') ||
    (await indexedDB.databases()).find((d) => d.name === name)?.version !== 1
  )
    throw Error('disposable v1 fixture required');
  await new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 2);
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}
