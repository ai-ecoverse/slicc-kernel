import { IDBFactory } from 'fake-indexeddb';

const fail = (name, message) => new DOMException(message ?? name, name);
const lost = () => fail('UnknownError', 'Connection is lost');
const transient = () =>
  fail('UnknownError', 'The operation failed for an unknown transient reason');
const closed = () => fail('InvalidStateError', 'AccessHandle is closed');
const VOID = new Set(['move', 'removeEntry', 'write', 'close', 'truncate']);
const never = () => new Promise(() => {});
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

async function streamOf(file, { keepExistingData = false } = {}) {
  let data = keepExistingData
    ? new Uint8Array(await (await file.getFile()).arrayBuffer())
    : new Uint8Array(0);
  const sized = (size) => {
    const next = new Uint8Array(size);
    next.set(data.subarray(0, size));
    data = next;
  };
  return {
    async write(chunk) {
      const { position = data.length, data: given = chunk } = chunk;
      const part =
        typeof given === 'string'
          ? new TextEncoder().encode(given)
          : new Uint8Array(given.arrayBuffer ? await given.arrayBuffer() : given);
      sized(Math.max(data.length, position + part.length));
      data.set(part, position);
    },
    truncate: async (size) => sized(size),
    abort: async () => undefined,
    async close() {
      const access = await file.createSyncAccessHandle();
      access.truncate(0);
      access.write(data, { at: 0 });
      access.close();
    },
  };
}

export function cutStorage(disk, { factory = new IDBFactory(), streams = false } = {}) {
  const state = { steps: 0, names: [], cuts: 0, refuses: 0, silent: 0, uncaught: [], mute: {} };
  const muted = (name) => {
    if (!(state.mute[name] > 0) || --state.mute[name] > 0) return false;
    state.silent++;
    return true;
  };
  let plans = [];
  let current;

  function connection() {
    return { dead: false, opened: new Set(), dbs: new Set(), running: new Set() };
  }

  function cut(link, { late = 0, down = 0 } = {}) {
    if (link.dead) return;
    state.cuts++;
    link.dead = true;
    for (const access of link.opened) access.close();
    link.opened.clear();
    for (const tx of [...link.running]) tx.stop();
    const tell = () => {
      link.told = true;
      for (const tx of [...link.running]) tx.tell();
      for (const db of link.dbs) db.dispatchEvent(new Event('close'));
    };
    if (late > 0) setTimeout(tell, late);
    else tell();
    state.until = down > 0 ? later(down) : undefined;
    current = undefined;
  }

  const planned = (name) => {
    state.names.push(name);
    const step = ++state.steps;
    const plan = plans.find((each) => each.at === step || each.on === name);
    if (plan?.every) {
      plan.at += plan.every;
      plan.every += plan.grows ?? 0;
    }
    if (plan && !plan.every) plans = plans.filter((each) => each !== plan);
    return plan;
  };

  async function call(link, name, op) {
    await undefined;
    if (link.dead) throw link.told ? lost() : transient();
    const plan = planned(name);
    if (!plan) return op();
    if (plan.done) await op().catch(() => undefined);
    if (plan.silent) state.silent++;
    if (plan.silent === 'only') return never();
    cut(link, plan);
    if (plan.silent) return never();
    if (VOID.has(name) && !plan.refuses) return undefined;
    throw transient();
  }

  function access(link, native) {
    const made = {};
    const use = (name, op) => {
      if (!link.opened.has(native)) throw closed();
      const plan = planned(`sync ${name}`);
      if (!plan || plan.silent) return op();
      if (plan.full && name === 'write') {
        setTimeout(() => cut(link, plan));
        throw fail('QuotaExceededError');
      }
      const result = plan.done ? op() : undefined;
      cut(link, plan);
      if (!plan.done) throw closed();
      return result;
    };
    link.opened.add(native);
    for (const name of ['read', 'write', 'truncate', 'flush', 'getSize'])
      made[name] = (...args) => use(name, () => native[name](...args));
    made.close = () => {
      if (link.opened.delete(native)) native.close();
    };
    return made;
  }

  const sizeOf = (link, file) => {
    const plan = link.dead ? undefined : planned('size');
    if (plan && !plan.silent) cut(link, plan);
    return link.dead ? 0 : file.size;
  };

  const fileOf = (link, file, known) => ({
    name: file.name,
    get size() {
      known ??= sizeOf(link, file);
      return known;
    },
    lastModified: file.lastModified,
    slice: (...args) => fileOf(link, file.slice(...args)),
    arrayBuffer: () =>
      call(link, 'bytes', () => file.arrayBuffer()).catch((err) => {
        throw err.name === 'UnknownError' ? fail('NotFoundError') : err;
      }),
  });

  const natives = new WeakMap();

  function handle(link, native) {
    const child = (each) => handle(link, each);
    const list = async function* () {
      const found = await call(link, 'values', async () => {
        const all = [];
        for await (const each of native.values()) all.push(each);
        return all;
      });
      for (const each of found) yield child(each);
    };
    const made = {
      kind: native.kind,
      name: native.name,
      resolve: (other) => call(link, 'resolve', () => native.resolve(natives.get(other))),
      move: (dir, name) => call(link, 'move', () => native.move(natives.get(dir), name)),
    };
    natives.set(made, native);
    if (native.kind === 'file')
      return Object.assign(made, {
        getFile: () => call(link, 'getFile', async () => fileOf(link, await native.getFile())),
        createSyncAccessHandle: () =>
          call(link, 'createSyncAccessHandle', async () =>
            access(link, await native.createSyncAccessHandle())
          ),
        createWritable: (options) =>
          call(link, 'createWritable', async () => {
            const stream = await (streams ? streamOf(native, options) : native.createWritable());
            const on =
              (name) =>
              (...args) =>
                call(link, name, () => stream[name](...args));
            return {
              write: on('write'),
              truncate: on('truncate'),
              close: on('close'),
              abort: on('abort'),
            };
          }),
      });
    return Object.assign(made, {
      getFileHandle: (name, options) =>
        call(link, options?.create ? 'make' : 'getFileHandle', async () =>
          child(await native.getFileHandle(name, options))
        ),
      getDirectoryHandle: (name, options) =>
        call(link, options?.create ? 'makeFolder' : 'getDirectoryHandle', async () =>
          child(await native.getDirectoryHandle(name, options))
        ),
      removeEntry: (name, options) =>
        call(link, 'removeEntry', () => native.removeEntry(name, options)),
      values: list,
      async *keys() {
        for await (const each of list()) yield each.name;
      },
    });
  }

  function transaction(link, db, names, mode, shut) {
    if (link.told || shut) throw fail('InvalidStateError', 'The database connection is closing.');
    const real = db.transaction(names, mode);
    const shown = { oncomplete: null, onabort: null, error: null };
    let over = false;
    let quiet = false;
    const end = (how, error) => {
      if (over || quiet) return;
      over = true;
      link.running.delete(tx);
      shown.error = error;
      shown[how]?.({ target: shown });
    };
    const tx = {
      stop: () => {
        try {
          real.abort();
        } catch {}
      },
      tell: () => end('onabort', fail('UnknownError', 'An internal error in the server')),
    };
    link.running.add(tx);
    real.oncomplete = () => {
      if (quiet) return;
      if (link.dead) return link.told && tx.tell();
      const plan = planned(`${mode} done`);
      if (!plan) return end('oncomplete');
      if (plan.silent) state.silent++;
      if (plan.silent === 'only') return;
      cut(link, plan);
    };
    real.onabort = () => {
      if (!link.dead) end('onabort', real.error);
    };
    const answering = (request) => {
      let handler;
      Object.defineProperty(request, 'onsuccess', {
        set: (given) => {
          handler = given;
        },
      });
      request.addEventListener('success', (event) => {
        if (!handler) return;
        const plan = link.dead ? undefined : planned('got');
        if (plan?.silent) state.silent++;
        if (plan?.silent === 'only') {
          quiet = true;
          return real.abort();
        }
        if (plan) cut(link, plan);
        try {
          handler.call(request, event);
        } catch (err) {
          state.uncaught.push(err);
        }
      });
      return request;
    };
    const writes = (store) =>
      new Proxy(store, {
        get(target, name) {
          const value = Reflect.get(target, name, target);
          if (typeof value !== 'function') return value;
          if (/^(get|getAll|count|openCursor)$/.test(name))
            return (...args) =>
              link.dead && !link.told ? {} : answering(value.apply(target, args));
          if (name !== 'put' && name !== 'delete') return value.bind(target);
          return (...args) => {
            if (link.dead && !link.told) return {};
            const request = value.apply(target, args);
            const plan = link.dead ? undefined : planned(name);
            if (plan && !plan.silent) queueMicrotask(() => cut(link, plan));
            return request;
          };
        },
      });
    return Object.assign(shown, {
      objectStore: (name) => writes(real.objectStore(name)),
      abort: () => real.abort(),
    });
  }

  const link = () => {
    current ??= connection();
    return current;
  };

  const idb = {
    open(name, version) {
      if (muted('open')) return {};
      const request = factory.open(state.emptied ? `${name}-emptied` : name, version);
      const mine = {};
      request.onupgradeneeded = (event) => {
        mine.result = request.result;
        mine.onupgradeneeded?.(event);
      };
      request.onsuccess = async () => {
        await state.until;
        if (state.refuses-- > 0) {
          mine.error = lost();
          return mine.onerror?.();
        }
        const at = link();
        const db = new EventTarget();
        db.name = name;
        db.transaction = (names, mode) => transaction(at, request.result, names, mode, db.closed);
        db.close = () => {
          db.closed = true;
          request.result.close();
        };
        request.result.onversionchange = () => db.onversionchange?.();
        at.dbs.add(db);
        mine.result = db;
        mine.onsuccess?.();
      };
      return mine;
    },
  };

  return {
    state,
    factory: idb,
    raw: factory,
    top: async () => {
      await state.until;
      if (muted('top')) return never();
      return handle(link(), disk);
    },
    plan(...next) {
      state.steps = 0;
      state.names = [];
      state.cuts = 0;
      state.silent = 0;
      plans = next;
    },
    cut: (options) => cut(link(), options),
  };
}
