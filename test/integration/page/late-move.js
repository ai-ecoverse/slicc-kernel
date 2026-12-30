const WATCH_MS = 1000;
const workers = new Map();
const watches = new Map();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

window.start = (id, lanes, early) =>
  new Promise((resolve, reject) => {
    const counts = new SharedArrayBuffer(8);
    const worker = new Worker('/late-move-worker.js', { type: 'module' });
    const errors = [];
    workers.set(id, { worker, errors, counts: new Int32Array(counts) });
    worker.onerror = (event) => reject(new Error(event.message));
    worker.onmessage = ({ data }) => {
      if (data.error) errors.push(data.error);
      if (data.error) reject(new Error(data.error));
      else resolve();
    };
    worker.postMessage({ id, lanes, counts, early });
  });

window.stop = (id) => {
  const { worker, counts, errors } = workers.get(id);
  worker.terminate();
  workers.delete(id);
  return { flying: Atomics.load(counts, 0) - Atomics.load(counts, 1), errors };
};

window.busy = () =>
  new Promise((resolve) => {
    const worker = new Worker('/late-move-busy.js', { type: 'module' });
    workers.set('busy', { worker });
    worker.onmessage = () => resolve();
  });

async function names(dir) {
  const found = new Set();
  for await (const name of dir.keys()) found.add(name);
  return found;
}

async function look(dir, from) {
  const began = performance.now() - from;
  const found = await names(dir);
  return { began, found, ended: performance.now() - from };
}

async function watched(id, root, a, b) {
  const from = performance.now();
  let last = await look(a, from);
  const first = last;
  const late = [];
  let looks = 1;
  while (last.ended < WATCH_MS) {
    const now = await look(a, from);
    looks++;
    for (const name of last.found.symmetricDifference(now.found))
      late.push({
        name,
        to: now.found.has(name) ? 'a' : 'b',
        after: Math.round(last.began * 10) / 10,
        by: Math.round(now.ended * 10) / 10,
        look: looks,
        made: name.startsWith('o') && now.found.has(name),
        firstEnded: Math.round(first.ended * 10) / 10,
      });
    last = now;
    if (now.ended > 300) await pause(now.ended > 1000 ? 50 : 10);
  }
  const other = await names(b);
  const all = new Set([...last.found, ...other]);
  const twice = [...all].filter(
    (name) => name.startsWith('p') && last.found.has(name) && other.has(name)
  );
  await root.removeEntry(id, { recursive: true });
  return { late, looks, first: first.ended, names: all.size, twice };
}

window.watch = async (id) => {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle(id);
  const [a, b] = [await top.getDirectoryHandle('a'), await top.getDirectoryHandle('b')];
  watches.set(
    id,
    navigator.locks.request(id, () => watched(id, root, a, b))
  );
  for (;;) {
    const { pending } = await navigator.locks.query();
    if (pending.some(({ name }) => name === id)) return;
    await pause(1);
  }
};
window.watched = (id) => watches.get(id);
window.ready = true;
