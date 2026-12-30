const WATCH_MS = 1000;
const NEW = 84;
const workers = new Map();
const watches = new Map();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

window.phase = 'none';
window.start = (id, lanes, how, early) =>
  new Promise((resolve, reject) => {
    const worker = new Worker('/late-over-worker.js', { type: 'module' });
    const errors = [];
    workers.set(id, { worker, errors });
    worker.onerror = (event) => reject(new Error(event.message));
    worker.onmessage = ({ data }) => {
      if (data.error) errors.push(data.error);
      if (data.error) reject(new Error(data.error));
      else resolve();
    };
    worker.postMessage({ id, lanes, how, early });
  });

window.stop = (id) => {
  const { worker, errors } = workers.get(id);
  worker.terminate();
  workers.delete(id);
  return { errors };
};

window.busy = () =>
  new Promise((resolve) => {
    const worker = new Worker('/late-over-busy.js', { type: 'module' });
    workers.set('busy', { worker });
    worker.onmessage = () => resolve();
  });

const fill = async (file) => {
  const out = await file.createWritable();
  await out.write(new Uint8Array(5000).fill(NEW));
  await out.close();
};
const ACTS = {
  'renames another file there': ({ dir, other }) => other.move(dir, 'w'),
  'removes it and makes a new one': async ({ dir }) => {
    await dir.removeEntry('w').catch((err) => {
      if (err.name !== 'NotFoundError') throw err;
    });
    await fill(await dir.getFileHandle('w', { create: true }));
  },
  'writes it anew': async ({ dir }) => fill(await dir.getFileHandle('w', { create: true })),
  'removes its folder': async ({ top, name }) => {
    await top.removeEntry(name, { recursive: true }).catch((err) => {
      if (err.name !== 'NotFoundError') throw err;
    });
  },
  'removes its folder and makes both again': async ({ top, name }) => {
    await top.removeEntry(name, { recursive: true }).catch((err) => {
      if (err.name !== 'NotFoundError') throw err;
    });
    const dir = await top.getDirectoryHandle(name, { create: true });
    await fill(await dir.getFileHandle('w', { create: true }));
  },
};
window.acts = Object.keys(ACTS);

async function content(top, name) {
  try {
    const file = await (await (await top.getDirectoryHandle(name)).getFileHandle('w')).getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const old = bytes.includes(68);
    const fresh = bytes.includes(NEW);
    return old && fresh ? 'mixed' : old ? 'old' : fresh ? 'new' : 'empty';
  } catch (err) {
    return err.name;
  }
}

async function acted(now, act, place) {
  window.phase = 'acts';
  const refused = new Set();
  for (;;) {
    try {
      await act(place);
      return { at: now(), refused: [...refused] };
    } catch (err) {
      refused.add(err.name);
      if (now() > WATCH_MS) return { failed: err.name, refused: [...refused] };
      await pause(1);
    }
  }
}

async function watched(id, root, top, places) {
  const from = performance.now();
  const now = () => Math.round((performance.now() - from) * 10) / 10;
  const files = await Promise.all(
    places.map(async (place, i) => {
      const what = window.acts[i % window.acts.length];
      const done = await acted(now, ACTS[what], place);
      const seen = [];
      while (now() < WATCH_MS) {
        const is = await content(top, place.name);
        if (seen.at(-1)?.is !== is) seen.push({ is, at: now() });
        await pause(now() > 100 ? 10 : 0);
      }
      return { what, ...done, seen };
    })
  );
  await root.removeEntry(id, { recursive: true }).catch(() => undefined);
  return { files };
}

window.watch = async (id) => {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle(id);
  const others = await top.getDirectoryHandle('other');
  const places = [];
  for await (const name of top.keys())
    if (/^d[0-9]+$/.test(name)) {
      const dir = await top.getDirectoryHandle(name);
      places.push({ top, name, dir, other: await others.getFileHandle(`t${name.slice(1)}`) });
    }
  let granted = false;
  watches.set(
    id,
    navigator.locks.request(id, () => {
      granted = true;
      return watched(id, root, top, places);
    })
  );
  while (!granted) {
    const { pending } = await navigator.locks.query();
    if (pending.some(({ name }) => name === id)) return;
    await pause(1);
  }
};
window.watched = (id) => watches.get(id);
window.ready = true;
