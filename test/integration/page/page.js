import { attachKernel, createKernel, fetchTransport, serveHostfsPort } from '/dist/index.js';

const packages = {
  'node_modules/locktry/': ['package.json', 'locktry.wasm', 'host.mjs'],
  'node_modules/socktest/': ['package.json', 'bin/socktest', 'bin/socktest.wasm'],
  'node_modules/mounttest/': ['package.json', 'bin/mounttest.wasm'],
  'node_modules/httptest/': ['package.json', 'bin/httptest.wasm'],
  'node_modules/ttytest/': ['package.json', 'bin/ttytest.wasm'],
  'node_modules/statfstest/': ['package.json', 'bin/statfstest.mjs'],
  'node_modules/watchtest/': ['package.json', 'bin/watchtest.mjs'],
  'node_modules/jstest/': [
    'package.json',
    'bin/jstest.mjs',
    'bin/nomain.mjs',
    'bin/broken.mjs',
    'bin/echo.mjs',
  ],
  'node_modules/@ai-ecoverse/wasm-bash/': ['package.json', 'bin/bash', 'bin/bash.wasm'],
  'node_modules/@ai-ecoverse/wasm-curl/': ['package.json', 'bin/curl', 'bin/curl.wasm'],
  'node_modules/@ai-ecoverse/wasm-tls-engine/': [
    'package.json',
    'dist/slicc-tls-engine.mjs',
    'dist/slicc-tls-engine.wasm',
    'dist/roots.der',
  ],
  'node_modules/@ai-ecoverse/wasm-coreutils/': [
    'package.json',
    'bin/coreutils',
    'bin/coreutils.wasm',
  ],
};

function ask(worker, message) {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => resolve(data);
    worker.onerror = (event) => reject(new Error(event.message));
    worker.postMessage(message);
  });
}

async function walk(path, create = false) {
  let dir = await navigator.storage.getDirectory();
  for (const part of path.split('/').filter(Boolean)) {
    dir = await dir.getDirectoryHandle(part, { create });
  }
  return dir;
}

async function file(path, create = false) {
  const parts = path.split('/');
  const name = parts.pop();
  return (await walk(parts.join('/'), create)).getFileHandle(name, { create });
}

function same(have, want) {
  if (have.length !== want.length) return false;
  for (let i = 0; i < have.length; i++) if (have[i] !== want[i]) return false;
  return true;
}

async function install() {
  for (const [dir, names] of Object.entries(packages)) {
    for (const name of names) {
      const source = dir.replace(/^node_modules\/(?!@)/, 'fixtures/');
      const bytes = await fetchBytes(`/${source}${name}`);
      const handle = await file(dir + name, true);
      if (same(new Uint8Array(await (await handle.getFile()).arrayBuffer()), bytes)) continue;
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
    }
  }
}

const inFlight = new Set();

async function tracked(what, work) {
  const entry = { what, since: Date.now() };
  inFlight.add(entry);
  try {
    return await work(entry);
  } finally {
    inFlight.delete(entry);
  }
}

window.inFlight = () => [...inFlight].map((e) => ({ ...e, ms: Date.now() - e.since }));

const STALL = 12000;

function fetchOnce(url) {
  return tracked(`fetch ${url}`, async (entry) => {
    entry.bytes = 0;
    entry.last = Date.now();
    const controller = new AbortController();
    const watch = setInterval(() => {
      if (Date.now() - entry.last > STALL) {
        controller.abort(Object.assign(new Error(`no data for ${STALL} ms`), { stalled: true }));
      }
    }, 1000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`${response.status}`);
      const reader = response.body.getReader();
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        entry.bytes += value.length;
        entry.last = Date.now();
      }
      const out = new Uint8Array(entry.bytes);
      let at = 0;
      for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.length;
      }
      return out;
    } catch (err) {
      const ms = Date.now() - entry.since;
      const reason = controller.signal.reason ?? err;
      throw Object.assign(
        new Error(`fetching ${url}: ${reason}, after ${entry.bytes} bytes in ${ms} ms`),
        { stalled: reason?.stalled === true, bytes: entry.bytes, ms }
      );
    } finally {
      clearInterval(watch);
    }
  });
}

const stalls = [];
const large = [];
const LARGE = 20 * 1024 * 1024;
const RETRIES = 3;

window.takeStalls = () => stalls.splice(0);
window.takeLargeFetches = () => large.splice(0);

async function fetchBytes(url) {
  const start = Date.now();
  for (let retry = 0; ; retry++) {
    const attempt = Date.now();
    try {
      const bytes = await fetchOnce(url);
      if (bytes.length > LARGE || retry > 0) {
        large.push(
          `chrome fetched ${url}: ${bytes.length} bytes in ${Date.now() - start} ms, ${retry} re-fetches`
        );
      }
      return bytes;
    } catch (err) {
      if (!err.stalled) throw err;
      stalls.push(
        `chrome stalled on ${url} (attempt ${retry + 1}) after ${err.bytes} bytes ` +
          `(no data for ${STALL / 1000} s, ${((Date.now() - attempt) / 1000).toFixed(1)} s in)` +
          (retry < RETRIES ? '; re-fetching' : '; giving up')
      );
      if (retry === RETRIES) throw err;
    }
  }
}

window.copyTree = async (from, to, names) => {
  for (const name of names) {
    const parts = (to + name).split('/');
    const base = parts.pop();
    const handle = await (await walk(parts.join('/'), true)).getFileHandle(base, { create: true });
    const writable = await handle.createWritable();
    await writable.write(await fetchBytes(`/${from}${name}`));
    await writable.close();
  }
  return names.length;
};

window.objects = new Map();
window.s3Puts = new Map();

const REGISTRY = 'http://registry.test/';

function registryTransport(inner) {
  return {
    traits: inner.traits,
    fetch(req) {
      if (!req.url.startsWith(REGISTRY)) return inner.fetch(req);
      const rest = req.url.slice(REGISTRY.length).split('?')[0];
      const path = rest.includes('/-/') ? rest : `${decodeURIComponent(rest)}/index.json`;
      return inner.fetch({ ...req, url: `${location.origin}/registry/${path}` });
    },
  };
}

function uploadSink(inner, maxRequestBody) {
  let seen;
  window.firstPart = new Promise((resolve) => {
    seen = resolve;
  });
  const hex = (buffer) =>
    Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
  return {
    traits: { ...inner.traits, maxRequestBody, streamingBodies: true },
    async fetch(req) {
      if (!req.url.startsWith('http://upload-sink.test/')) return inner.fetch(req);
      const parts = [];
      let length = 0;
      for await (const part of req.bodyStream ?? (req.body ? [req.body] : [])) {
        if (length === 0) seen(new TextDecoder().decode(part));
        parts.push(part);
        length += part.length;
      }
      const all = new Uint8Array(length);
      let at = 0;
      for (const part of parts) {
        all.set(part, at);
        at += part.length;
      }
      const digest = hex(await crypto.subtle.digest('SHA-256', all));
      const text = `${req.bodyStream ? 'stream' : 'whole'} ${length} ${digest}`;
      return {
        status: 200,
        statusText: 'OK',
        headers: [['content-type', 'text/plain']],
        body: (async function* () {
          yield new TextEncoder().encode(text);
        })(),
        cancel: async () => {},
      };
    },
  };
}

function storeTransport(inner) {
  const reply = (status, bytes = new Uint8Array(0)) => ({
    status,
    statusText: '',
    headers: [],
    body: (async function* () {
      if (bytes.length) yield bytes;
    })(),
    cancel: async () => {},
  });
  return {
    traits: inner.traits,
    async fetch(req) {
      if (!req.url.startsWith('http://mock-s3.test/')) return inner.fetch(req);
      const url = new URL(req.url);
      const key = decodeURIComponent(url.pathname.replace(/^\/bucket\/?/, ''));
      const objects = window.objects;
      const stall = window.s3Stall;
      if (stall && stall.method === req.method && (stall.key === '*' || stall.key === key))
        await stall.until;
      if (req.method === 'PUT') window.s3Puts.set(key, (window.s3Puts.get(key) ?? 0) + 1);
      if (req.method === 'GET' && url.searchParams.has('list')) {
        const prefix = url.searchParams.get('list');
        const listed = [...objects]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, o]) => ({ key: k, size: o.body.length, mtime: o.mtime }));
        return reply(200, new TextEncoder().encode(JSON.stringify(listed)));
      }
      if (req.method === 'PUT') {
        if (window.refusePuts) return reply(503);
        if (
          objects.has(key) &&
          req.headers.some(
            ([name, value]) => name.toLowerCase() === 'if-none-match' && value === '*'
          )
        )
          return reply(412);
        objects.set(key, { body: req.body ?? new Uint8Array(0), mtime: Date.now() });
        return reply(200);
      }
      if (!objects.has(key)) return reply(404);
      if (req.method === 'DELETE') {
        objects.delete(key);
        return reply(200);
      }
      return reply(200, objects.get(key).body);
    },
  };
}

window.installTree = async (dir, names) => {
  const dirs = new Set(names.map((name) => (dir + name).split('/').slice(0, -1).join('/')));
  for (const path of [...dirs].sort()) await walk(path, true);
  let next = 0;
  const copy = async () => {
    while (next < names.length) {
      const name = names[next++];
      const bytes = await fetchBytes(`/${dir}${name}`);
      const parts = (dir + name).split('/');
      const base = parts.pop();
      const handle = await (await walk(parts.join('/'))).getFileHandle(base, { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
    }
  };
  await Promise.all(Array.from({ length: 8 }, copy));
  return names.length;
};

window.probe = async () => {
  const worker = new Worker(new URL('./probe-worker.js', import.meta.url), { type: 'module' });
  const report = await ask(worker, { depth: 1 });
  worker.terminate();
  return { isolated: crossOriginIsolated, workers: report };
};

function withTracking(kernel) {
  const run = kernel.run.bind(kernel);
  kernel.run = (argv, options) => tracked(`run ${JSON.stringify(argv)}`, () => run(argv, options));
  return kernel;
}

window.pendingMedia = [];
window.hostfsPorts = [];
window.hostfsStall = false;
window.dropHostfsPort = () => {
  const last = window.hostfsPorts.at(-1);
  last.port.onmessage = null;
  last.stop();
};

function pageHostfs(grant) {
  const send = async (path, init) => {
    const response = await fetch(`${grant.url}${path}`, {
      ...init,
      headers: { ...init.headers, 'X-Hostfs-Token': grant.token },
    });
    if (response.ok) return response;
    const body = await response.json().catch(() => ({}));
    throw Object.assign(new Error(body.message ?? 'EIO'), {
      code: response.headers.get('X-Hostfs-Errno') ?? 'EIO',
    });
  };
  const json = { 'Content-Type': 'application/json' };
  const stall = () => (window.hostfsStall ? new Promise(() => {}) : null);
  return {
    capabilities: grant.capabilities ?? {},
    token: grant.token,
    maxIo: grant.capabilities?.maxIo ?? 16 * 1024 * 1024,
    async call(op, body = {}) {
      await stall();
      const r = await send('/api/hostfs', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ op, ...body }),
      });
      return r.json();
    },
    async read(fh, offset, size, ifMatch) {
      await stall();
      const body = JSON.stringify({
        op: 'read',
        fh,
        offset,
        size,
        ...(ifMatch ? { ifMatch } : {}),
      });
      const r = await send('/api/hostfs', { method: 'POST', headers: json, body });
      return new Uint8Array(await r.arrayBuffer());
    },
    async write(fh, offset, bytes) {
      await stall();
      await send('/api/hostfs/write', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Hostfs-Request': JSON.stringify({ fh, offset }),
        },
        body: bytes,
      });
    },
    async watch(signal, onEvent, onOpen) {
      const r = await send('/api/hostfs/watch', { method: 'POST', headers: {}, signal });
      onOpen?.();
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buffered += decoder.decode(value, { stream: true });
          const lines = buffered.split('\n');
          buffered = lines.pop();
          for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
        }
      } catch (err) {
        if (!signal.aborted) throw Object.assign(err, { code: 'ENOTCONN' });
      }
    },
  };
}

const media = {
  requestDirectory: () => walk('picked', true),
  onMountPending: (pending) => window.pendingMedia.push(pending),
  hostfs: async (source, { readonly }) => {
    const { url, key } = window.hostfsProxy;
    const response = await fetch(`${url}/api/hostfs/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': key },
      body: JSON.stringify({ mount: source, readonly }),
    });
    if (!response.ok) throw new Error(`grant refused: ${response.status}`);
    const grant = { url, ...(await response.json()) };
    if (!window.hostfsOverPort) return grant;
    const { port1, port2 } = new MessageChannel();
    window.hostfsPorts.push({ port: port2, stop: serveHostfsPort(port2, pageHostfs(grant)) });
    return {
      port: port1,
      token: `page-${window.hostfsPorts.length}`,
      capabilities: grant.capabilities,
    };
  },
};

window.insertPending = async (index) => {
  await window.pendingMedia[index].insert();
  return true;
};

const cdpLinks = new Map();
let cdpNext = 0;

window.cdpIn = (id, message, closed) => {
  const conn = cdpLinks.get(id);
  if (!conn) return false;
  if (closed === undefined) conn.onmessage?.(message);
  else {
    cdpLinks.delete(id);
    conn.onclose?.(closed || undefined);
  }
  return true;
};

const cdpHook = async (request) => {
  const id = ++cdpNext;
  const out = (message) => window.cdpOut(JSON.stringify({ id, ...message }));
  const conn = {
    onmessage: null,
    onclose: null,
    send: (m) => out({ m }),
    close: () => {
      if (cdpLinks.delete(id)) out({ close: true });
    },
  };
  cdpLinks.set(id, conn);
  out({ open: request });
  return conn;
};

window.clipboard = { text: '', refuse: false, calls: [] };

const clipboardHook = {
  read: async (stamp) => {
    window.clipboard.calls.push({ op: 'read', stamp });
    if (window.clipboard.refuse) {
      throw new DOMException('The clipboard needs the tab in front', 'NotAllowedError');
    }
    return window.clipboard.text;
  },
  write: async (text, stamp) => {
    window.clipboard.calls.push({ op: 'write', text, stamp });
    if (window.clipboard.refuse) {
      throw new DOMException('The clipboard needs the tab in front', 'NotAllowedError');
    }
    window.clipboard.text = text;
  },
};

window.requests = { calls: [], flows: [] };

const flow = () => {
  const state = { produced: 0, pulls: [], cancelled: null };
  window.requests.flows.push(state);
  return new ReadableStream({
    pull(controller) {
      if (state.produced >= 256 * 1024 * 1024) return controller.close();
      controller.enqueue(new Uint8Array(65536).fill((state.produced / 65536) % 251));
      state.produced += 65536;
      state.pulls.push([performance.now(), state.produced]);
    },
    cancel(reason) {
      state.cancelled = String(reason);
    },
  });
};

const requestHook = {
  kinds: { 'page.echo': {}, 'page.fail': {}, 'page.count': {}, 'page.held': {}, 'test.flow': {} },
  handle: async (request) => {
    if (request.kind === 'test.flow') return flow();
    window.requests.calls.push({
      kind: request.kind,
      options: request.options,
      stamp: request.stamp,
    });
    if (request.kind === 'page.held') {
      await request.body.getReader().read();
      return 'ok';
    }
    if (request.kind === 'page.count') {
      let done = false;
      return new ReadableStream({
        async pull(controller) {
          if (done) return controller.close();
          let n = 0;
          for await (const chunk of request.body) n += chunk.length;
          done = true;
          controller.enqueue(new TextEncoder().encode(String(n)));
        },
      });
    }
    if (request.kind === 'page.fail')
      throw Object.assign(new Error('the page said no'), { name: 'NotAllowedError' });
    const chunks = [];
    for await (const chunk of request.body) chunks.push(...chunk);
    request.progress('echoing');
    return new Uint8Array([...new TextEncoder().encode('page:'), ...chunks]);
  },
};

window.boundRun = async (script) => {
  const bound = {
    kinds: { 'page.echo': {} },
    handle: async (request) => {
      window.requests.calls.push({
        kind: `bound ${request.kind}`,
        options: {},
        stamp: request.stamp,
      });
      return 'bound';
    },
  };
  const client = await attachKernel(await window.kernel.connect({ requests: bound, tag: 'agent' }));
  const r = await client.run(['bash', '-c', script], { cwd: '/tmp' });
  client.close();
  return r;
};

window.devices = { calls: [], ports: [], nodes: new Map() };

const fakeDevices = (name) => ({
  open(request) {
    window.devices.calls.push({ page: name, op: 'open', path: request.path, flags: request.flags });
    let controller;
    const readable = new ReadableStream(
      {
        start: (c) => {
          controller = c;
        },
      },
      { highWaterMark: 0 }
    );
    const port = { name, push: (text) => controller.enqueue(new TextEncoder().encode(text)) };
    window.devices.ports.push(port);
    const writable = new WritableStream({
      write: (chunk) => controller.enqueue(chunk.slice()),
    });
    return {
      readable,
      writable,
      control: async (op, args) => {
        window.devices.calls.push({ page: name, op, ...(args ? { args } : {}) });
        if (op === 'close' && (readable.locked || writable.locked))
          throw new DOMException('the streams are locked', 'InvalidStateError');
        if (op === 'close') window.devices.calls.at(-1).unlocked = true;
        if (op === 'signals')
          return {
            clearToSend: true,
            dataCarrierDetect: false,
            dataSetReady: true,
            ringIndicator: false,
          };
      },
    };
  },
});

window.addDevice = async (spec) => {
  const node = await window.kernel.devices.add(spec);
  window.devices.nodes.set(spec.path, node);
  return true;
};

window.removeDevice = async (path) => {
  await window.devices.nodes.get(path).remove();
  return true;
};

window.attachedDevice = async (script) => {
  const port = await window.kernel.connect({ devices: 'attach' });
  const client = await attachKernel(port, { devices: fakeDevices('tab') });
  const bound = await window.kernel.connect({ devices: fakeDevices('agent') });
  await window.kernel.devices.add({ path: 'ttyACM0', client: port });
  await window.kernel.devices.add({ path: 'ttyACM1', client: bound });
  const r = await client.run(['bash', '-c', script], { cwd: '/tmp' });
  client.close();
  return r;
};

window.extraTraits = {};

const exitTransport = (exit) => ({
  traits: {
    manualRedirects: false,
    encodedBodies: false,
    maxRequestBody: 64 * 1024 * 1024,
    crossOrigin: 'any',
    exit: { kind: 'local', caps: ['net', 'http'] },
  },
  async fetch(request) {
    const sent = await fetch(exit, {
      method: 'POST',
      body: JSON.stringify({ url: request.url, method: request.method, headers: request.headers }),
      signal: request.signal,
    });
    const { status, statusText, headers, body } = await sent.json();
    return {
      status,
      statusText,
      headers,
      body: (async function* () {
        yield new TextEncoder().encode(body);
      })(),
      cancel: async () => undefined,
    };
  },
});

const liveTraits = (inner) => ({
  fetch: (...args) => inner.fetch(...args),
  ...(inner.websocket ? { websocket: (...args) => inner.websocket(...args) } : {}),
  get traits() {
    return { ...inner.traits, ...window.extraTraits };
  },
});

window.integrityAsked = [];

function protection({ hashes, unknown, ...rest }) {
  if (!hashes) return rest;
  const lookup = async (path) => {
    window.integrityAsked.push(path);
    return hashes[path];
  };
  return { ...rest, integrity: { lookup, ...(unknown ? { unknown } : {}) } };
}

window.sealedFetch = { calls: [], mode: 'fill', stopped: [] };

const sealedFetchHook = {
  request: async () => ({ v: 1, ok: true }),
  async fetch(req, { signal }) {
    const state = window.sealedFetch;
    signal.addEventListener('abort', () => state.stopped.push(String(signal.reason)));
    const parts = [];
    for await (const part of req.bodyStream ?? []) parts.push(part);
    if (req.body) parts.push(req.body);
    const sent = await new Blob(parts).text();
    state.calls.push({ caller: req.caller, method: req.method, url: req.url, sent });
    if (state.mode === 'throw') throw new Error('no rule');
    if (state.mode === 'hang') return new Promise(() => undefined);
    const body = (async function* () {
      yield new TextEncoder().encode('scrubbed');
      yield new TextEncoder().encode(' reply');
    })();
    return {
      status: 200,
      statusText: 'OK',
      headers: [['content-type', 'text/plain']],
      body,
      cancel: async () => undefined,
      ...(state.mode === 'hops' ? { redirects: [] } : {}),
    };
  },
};

window.sealedAsk = { asks: [], aborted: [] };

const sealedAskHook = (req, { signal }) => {
  const state = window.sealedAsk;
  const held = Promise.withResolvers();
  const at = state.asks.push({ req, answer: held.resolve }) - 1;
  signal.addEventListener('abort', () => state.aborted.push({ at, reason: String(signal.reason) }));
  return held.promise;
};

window.answerAsk = (at, reply) => window.sealedAsk.asks[at].answer(reply);

const extensionFetch = (exit) => async (url, init) => {
  const sent = await fetch(exit, {
    method: 'POST',
    body: JSON.stringify({ url, method: init.method, headers: [...new Headers(init.headers)] }),
    signal: init.signal,
  });
  const { status, statusText, headers, body } = await sent.json();
  return new Response(body, { status, statusText, headers });
};

window.boot = async (options = {}) => {
  await install();
  const base = options.exit
    ? exitTransport(options.exit)
    : options.extension
      ? fetchTransport({ fetch: extensionFetch(options.extension) })
      : fetchTransport(options.hint ? { hint: options.hint } : {});
  const sunk = options.uploadSink ? uploadSink(base, options.uploadSink) : base;
  const stored = options.store ? storeTransport(sunk) : sunk;
  const served = options.registry ? registryTransport(stored) : stored;
  const transport = options.liveTraits ? liveTraits(served) : served;
  const network = options.network === false ? {} : { network: { transport } };
  const policy =
    options.processMounts === undefined ? {} : { processMounts: options.processMounts };
  const handles = options.media === undefined ? {} : { media: options.media };
  window.kernel = withTracking(
    await createKernel({
      root: await navigator.storage.getDirectory(),
      ...network,
      ...media,
      ...policy,
      ...handles,
      ...(options.cdp ? { cdp: cdpHook } : {}),
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
      ...(options.protect ? { protect: protection(options.protect) } : {}),
      ...(options.clipboard ? { clipboard: clipboardHook } : {}),
      ...(options.sealedFetch ? { sealed: sealedFetchHook } : {}),
      ...(options.sealedAsk ? { sealed: sealedAskHook } : {}),
      ...(options.requests ? { requests: requestHook } : {}),
      ...(options.devices ? { devices: fakeDevices('page') } : {}),
      ...(options.worker ? { worker: new URL(options.worker, location.href) } : {}),
    })
  );
  return true;
};

window.secondKernel = async (options, name = 'second') => {
  window[name] = await createKernel({
    root: await navigator.storage.getDirectory(),
    network: { transport: fetchTransport() },
    ...options,
  });
  return true;
};

window.opfs = {
  async read(path) {
    return (await (await file(path)).getFile()).text().catch(() => null);
  },
  async write(path, text) {
    const writable = await (await file(path, true)).createWritable();
    await writable.write(text);
    await writable.close();
  },
  async list(path) {
    const names = [];
    for await (const name of (await walk(path)).keys()) names.push(name);
    return names.sort();
  },
  async exists(path) {
    return file(path).then(
      () => true,
      () =>
        walk(path).then(
          () => true,
          () => false
        )
    );
  },
};

window.terminal = async (argv, options) => {
  const decoder = new TextDecoder();
  const state = { screen: '', status: null };
  const term = await window.kernel.openTerminal(argv, options);
  term.onData = (bytes) => {
    state.screen += decoder.decode(bytes, { stream: true });
  };
  term.exited.then((status) => {
    state.status = status;
  });
  window.term = term;
  window.screen = state;
  return term.pid;
};

window.reboot = async () => {
  window.kernel.terminate();
  window.kernel = withTracking(
    await createKernel({ root: await navigator.storage.getDirectory(), ...media })
  );
  return true;
};

window.remove = async (path) => {
  const parts = path.split('/');
  const name = parts.pop();
  await (await walk(parts.join('/'))).removeEntry(name, { recursive: true });
  return true;
};

window.attachKernel = attachKernel;

window.agent = () => {
  const worker = new Worker(new URL('./agent-worker.js', import.meta.url), { type: 'module' });
  const events = [];
  const waiting = new Map();
  let id = 0;
  worker.onmessage = ({ data }) => {
    if (data.event) events.push(data);
    else waiting.get(data.id)?.(data);
  };
  const ask = (action, payload = {}, transfer = []) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      waiting.set(n, (d) => (d.error ? reject(new Error(d.error)) : resolve(d.result)));
      worker.postMessage({ id: n, action, ...payload }, transfer);
    });
  return { worker, events, ask };
};
