const WATCH_MS = 1000;
const workers = new Map();
const watches = new Map();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

window.start = (id, lanes, early) =>
  new Promise((resolve, reject) => {
    const counts = new SharedArrayBuffer(8);
    const worker = new Worker('/late-write-worker.js', { type: 'module' });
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
    const worker = new Worker('/late-write-busy.js', { type: 'module' });
    workers.set('busy', { worker });
    worker.onmessage = () => resolve();
  });

async function sizes(files) {
  const read = files.map(async (file) => {
    const { size, lastModified } = await file.getFile();
    return `${size}:${lastModified}`;
  });
  return Promise.all(read.map((one) => one.catch((err) => err.name)));
}

async function watched(id, root, files) {
  const from = performance.now();
  const now = () => Math.round((performance.now() - from) * 10) / 10;
  const look = async () => ({ began: now(), found: await sizes(files), ended: now() });
  let last = await look();
  const first = last;
  const late = [];
  let looks = 1;
  while (last.ended < WATCH_MS) {
    const next = await look();
    looks++;
    next.found.forEach((one, i) => {
      if (one !== last.found[i])
        late.push({ name: `w${i}`, after: last.began, by: next.ended, look: looks });
    });
    last = next;
    if (next.ended > 300) await pause(10);
  }
  await root.removeEntry(id, { recursive: true });
  return { late, looks, first: first.ended, twice: [] };
}

window.watch = async (id) => {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle(id);
  const dir = await top.getDirectoryHandle('a');
  const files = [];
  for await (const file of dir.values()) if (/^w[0-9]+$/.test(file.name)) files.push(file);
  watches.set(
    id,
    navigator.locks.request(id, () => watched(id, root, files))
  );
  for (;;) {
    const { pending } = await navigator.locks.query();
    if (pending.some(({ name }) => name === id)) return;
    await pause(1);
  }
};
window.watched = (id) => watches.get(id);
window.ready = true;
