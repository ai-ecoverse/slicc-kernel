const held = new Map();
const state = {};
const records = [];
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const now = () => performance.timeOrigin + performance.now();

const outcome = async (fn) => {
  try {
    const value = await fn();
    return value === undefined ? 'ok' : value;
  } catch (err) {
    return err?.name ?? String(err);
  }
};

async function dirAt(path, create = false) {
  let dir = await navigator.storage.getDirectory();
  for (const part of path.split('/').filter(Boolean))
    dir = await dir.getDirectoryHandle(part, { create });
  return dir;
}

async function fileAt(path, create = false) {
  const parts = path.split('/').filter(Boolean);
  const name = parts.pop();
  const dir = await dirAt(parts.join('/'), create);
  return dir.getFileHandle(name, { create });
}

const textOf = async (handle) => (await handle.getFile()).text();

async function put(handle, text) {
  const access = await handle.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
  try {
    access.truncate(0);
    access.write(encoder.encode(text), { at: 0 });
    access.flush();
  } finally {
    access.close();
  }
}

async function open(handle, mode) {
  if (mode === 'writable') return handle.createWritable({ keepExistingData: true });
  const sync =
    mode === 'sah-unsafe' ? 'readwrite-unsafe' : mode === 'sah-ro' ? 'read-only' : 'readwrite';
  return handle.createSyncAccessHandle({ mode: sync });
}

async function shut(access) {
  await access.close();
}

const stats = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const r = (x) => Math.round(x * 1000) / 1000;
  return { n: xs.length, mean: r(mean), p50: r(at(0.5)), p90: r(at(0.9)), max: r(sorted.at(-1)) };
};

async function timed(items, fn) {
  const times = [];
  for (const item of items) {
    const started = performance.now();
    await fn(item);
    times.push(performance.now() - started);
  }
  return stats(times);
}

const ops = {
  async make({ path, text }) {
    await put(await fileAt(path, true), text);
  },
  async hold({ key, path, mode }) {
    const handle = await fileAt(path);
    held.set(key, { handle, mode, access: await open(handle, mode) });
  },
  async release({ key }) {
    const entry = held.get(key);
    held.delete(key);
    if (entry) await shut(entry.access);
  },
  async heldWrite({ key, text }) {
    const { access } = held.get(key);
    const n = access.write(encoder.encode(text), { at: 0 });
    access.flush();
    return n;
  },
  async heldRead({ key }) {
    const { access } = held.get(key);
    const size = access.getSize();
    const bytes = new Uint8Array(size);
    access.read(bytes, { at: 0 });
    return decoder.decode(bytes);
  },
  async act({ path, action }) {
    return outcome(async () => {
      const handle = await fileAt(path);
      if (action === 'rename') return handle.move(`${handle.name}-renamed`);
      if (action === 'rm') {
        const parts = path.split('/').filter(Boolean);
        const name = parts.pop();
        return (await dirAt(parts.join('/'))).removeEntry(name);
      }
      if (action === 'writable') {
        const w = await handle.createWritable();
        await w.write('WORKER');
        await w.close();
        return;
      }
      const access = await open(handle, action);
      try {
        if (action === 'sah-unsafe') {
          access.write(encoder.encode('W'), { at: 0 });
          access.flush();
        }
      } finally {
        await shut(access);
      }
    });
  },
  async locatorStart({ base }) {
    const dir = await dirAt(base, true);
    const hO = await dir.getFileHandle('f', { create: true });
    await put(hO, 'OLD');
    const uniqueId = typeof FileSystemHandle.prototype.getUniqueId === 'function';
    state.locator = { dir, hO, uniqueId, idBefore: uniqueId ? await hO.getUniqueId() : 'absent' };
    return { uniqueId };
  },
  async locatorFinish() {
    const { dir, hO, uniqueId, idBefore } = state.locator;
    const id = async (h) => (uniqueId ? h.getUniqueId() : 'absent');
    const out = { uniqueId };
    const hN = await dir.getFileHandle('f');
    out.oldIsSameNew = await hO.isSameEntry(hN);
    out.oldReads = await outcome(() => textOf(hO));
    out.idsEqualAcrossRecreate = idBefore === (await id(hN));
    out.oldIdUnchanged = idBefore === (await id(hO));
    out.writeThroughOld = await outcome(async () => {
      const access = await hO.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
      access.write(encoder.encode('X'), { at: 0 });
      access.flush();
      access.close();
    });
    out.newAfterOldWrite = await textOf(hN);
    const hG = await dir.getFileHandle('g', { create: true });
    await put(hG, 'G');
    const hG2 = await dir.getFileHandle('g');
    const idG = await id(hG);
    out.renameFile = await outcome(() => hG.move('h'));
    out.movedHandleName = hG.name;
    out.idFollowsMove = idG === (await id(hG));
    out.movedIsSameH = await hG.isSameEntry(await dir.getFileHandle('h'));
    out.unmovedReads = await outcome(() => textOf(hG2));
    out.unmovedIdKept = idG === (await id(hG2));
    await put(await dir.getFileHandle('g', { create: true }), 'G-NEW');
    out.unmovedSeesNewG = await outcome(() => textOf(hG2));
    const dd = await dir.getDirectoryHandle('dd', { create: true });
    const hF = await dd.getFileHandle('f', { create: true });
    await put(hF, 'IN-DD');
    out.moveDir = await outcome(() => dd.move(dir, 'ee'));
    out.fileInMovedDirReads = await outcome(() => textOf(hF));
    const again = await dir.getDirectoryHandle('dd', { create: true });
    await put(await again.getFileHandle('f', { create: true }), 'NEW-DD');
    out.fileInMovedDirAfterRecreate = await outcome(() => textOf(hF));
    out.movedDirHandleSeesF = await outcome(async () => textOf(await dd.getFileHandle('f')));
    return out;
  },
  async observe({ base }) {
    if (typeof FileSystemObserver !== 'function') return 'absent';
    const observer = new FileSystemObserver((list) => {
      const t = now();
      for (const r of list)
        records.push({
          t,
          type: r.type,
          path: r.relativePathComponents?.join('/'),
          from: r.relativePathMovedFrom?.join('/'),
          kind: r.changedHandle?.kind,
        });
    });
    state.observer = observer;
    return outcome(async () => observer.observe(await dirAt(base, true), { recursive: true }));
  },
  async records() {
    return records.splice(0);
  },
  async cost({ base, n }) {
    const dir = await dirAt(base, true);
    const block = new Uint8Array(4096).fill(97);
    const names = Array.from({ length: n }, (_, i) => `c${i}`);
    const handles = [];
    for (const name of names) {
      const h = await dir.getFileHandle(name, { create: true });
      const access = await h.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
      access.write(block, { at: 0 });
      access.flush();
      access.close();
      handles.push(h);
    }
    const out = {};
    out.lookup = await timed(names, (name) => dir.getFileHandle(name));
    out.getFile = await timed(handles, async (h) => (await h.getFile()).size);
    out.sahOpenClose = await timed(handles, async (h) => {
      (await h.createSyncAccessHandle({ mode: 'readwrite-unsafe' })).close();
    });
    out.writeOpenClose = await timed(handles, async (h) => {
      const access = await h.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
      access.write(block, { at: 0 });
      access.flush();
      access.close();
    });
    const opened = [];
    for (const h of handles)
      opened.push(await h.createSyncAccessHandle({ mode: 'readwrite-unsafe' }));
    out.writeHeld = await timed(opened, async (access) => {
      access.write(block, { at: 0 });
      access.flush();
    });
    for (const access of opened) access.close();
    out.writable = await timed(handles, async (h) => {
      const w = await h.createWritable();
      await w.write(block);
      await w.close();
    });
    const twins = await Promise.all(names.map((name) => dir.getFileHandle(name)));
    out.isSameEntry = await timed(
      handles.map((h, i) => [h, twins[i]]),
      ([a, b]) => a.isSameEntry(b)
    );
    if (typeof FileSystemHandle.prototype.getUniqueId === 'function')
      out.getUniqueId = await timed(handles, (h) => h.getUniqueId());
    out.move = await timed(handles, (h) => h.move(`${h.name}m`));
    const pinned = [];
    for (const h of handles)
      pinned.push([h, await h.createSyncAccessHandle({ mode: 'readwrite-unsafe' })]);
    out.unpinMoveRepin = await timed(pinned, async (pair) => {
      pair[1].close();
      await pair[0].move(`${pair[0].name}p`);
      pair[1] = await pair[0].createSyncAccessHandle({ mode: 'readwrite-unsafe' });
    });
    for (const [, access] of pinned) access.close();
    return out;
  },
  async many({ base, n }) {
    const dir = await dirAt(base, true);
    const opened = [];
    let failed = 'none';
    const started = performance.now();
    for (let i = 0; i < n; i++) {
      try {
        const h = await dir.getFileHandle(`m${i}`, { create: true });
        opened.push(await h.createSyncAccessHandle({ mode: 'readwrite-unsafe' }));
      } catch (err) {
        failed = `${err?.name}: ${err?.message}`.slice(0, 200);
        break;
      }
    }
    const ms = performance.now() - started;
    const writes = await outcome(() => {
      for (const access of opened) {
        access.write(encoder.encode('x'), { at: 0 });
        access.flush();
      }
    });
    for (const access of opened) access.close();
    return { asked: n, opened: opened.length, failed, ms: Math.round(ms), writes };
  },
};

self.onmessage = async ({ data }) => {
  const { id, op, ...args } = data;
  try {
    self.postMessage({ id, value: await ops[op](args) });
  } catch (err) {
    self.postMessage({ id, error: `${err?.name}: ${err?.message}` });
  }
};
