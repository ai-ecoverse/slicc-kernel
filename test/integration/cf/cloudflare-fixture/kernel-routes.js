import {
  attachKernel,
  compiledTlsEngine,
  createCloudflareKernel,
  fetchTransport,
  fsError,
  inProcessMount,
} from '../../../../dist/cloudflare.js';
import createTlsEngine from '../../../../node_modules/@ai-ecoverse/wasm-tls-engine/dist/slicc-tls-engine.mjs';
import tlsWasm from '../../../../node_modules/@ai-ecoverse/wasm-tls-engine/dist/slicc-tls-engine.wasm';
import { fixtureAdapter } from '../../fixtures/lease-adapter.mjs';
import { dnsAnswer } from './dns-answer.js';
import { pendingTimers } from './timers.js';

function leb(n) {
  const out = [];
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n) byte |= 0x80;
    out.push(byte);
  } while (n);
  return out;
}

function taggedWasm(tag) {
  const name = new TextEncoder().encode('slicc-image');
  const payload = new TextEncoder().encode(tag);
  const body = [...leb(name.length), ...name, ...payload];
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, ...leb(body.length), ...body]);
}

export const FAKES = 12;

async function install(kernel) {
  for (let i = 0; i < FAKES; i++) {
    const name = i === 0 ? 'fake' : `fake${i}`;
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { abi: 'wasi', commands: { [name]: { wasm: 'fake.wasm' } } } })
    );
    await kernel.writeFile(`/node_modules/${name}/fake.wasm`, taggedWasm(name));
  }
}

const json = (value, status = 200) => Response.json(value, { status });

function readOnlyTree(files) {
  const refuse = async (path) => {
    throw fsError('EROFS', path);
  };
  const isDir = (path) => path === '/' || [...files.keys()].some((f) => f.startsWith(`${path}/`));
  const attr = (path) => {
    const bytes = files.get(path);
    if (bytes) return { kind: 'file', size: bytes.length, mtime: 0, mode: 0o555 };
    if (isDir(path)) return { kind: 'directory', size: 0, mtime: 0, mode: 0o555 };
    throw fsError('ENOENT', path);
  };
  const open = [];
  const reads = [];
  const handlers = {
    getattr: async (path) => attr(path),
    readdir: async (path) => {
      const prefix = path === '/' ? '/' : `${path}/`;
      const names = [...files.keys()]
        .filter((f) => f.startsWith(prefix))
        .map((f) => f.slice(prefix.length).split('/')[0]);
      return [...new Set(names)].map((name) => ({ name, kind: attr(prefix + name).kind }));
    },
    open: async (path, flags) => {
      if (flags.write || flags.create || flags.truncate) throw fsError('EROFS', path);
      attr(path);
      reads.push(path);
      return open.push(path);
    },
    read: async (fh, offset, size) => files.get(open[fh - 1]).slice(offset, offset + size),
    release: async () => {},
    write: refuse,
    mkdir: refuse,
    rmdir: refuse,
    unlink: refuse,
    rename: refuse,
  };
  const driver = { handlers, capabilities: { readonly: true, ranges: true }, reads };
  driver.served = (served) => {
    driver.invalidate = (path) => served.invalidate([path]);
  };
  return driver;
}

const TARGETS = [{ targetId: 't1', type: 'page', title: 'fixture', url: 'about:blank' }];

function fakeBrowser(modeOf) {
  return async (request) => {
    const mode = modeOf(request.runtime);
    if (mode === 'reject') throw new Error(`no browser for runtime ${request.runtime}`);
    let onclose = null;
    const gone = () => onclose?.('the browser went away');
    return {
      onmessage: null,
      get onclose() {
        return onclose;
      },
      set onclose(next) {
        onclose = next;
        if (next && mode === 'close') gone();
      },
      send(message) {
        if (mode === 'close') return gone();
        const { id } = JSON.parse(message);
        queueMicrotask(() =>
          this.onmessage?.(JSON.stringify({ id, result: { targetInfos: TARGETS } }))
        );
      },
      close() {},
    };
  };
}

function stampedLink(stamp, { name }) {
  return {
    onmessage: null,
    onclose: null,
    send(bytes) {
      const prefix = new TextEncoder().encode(name + ':' + stamp.users + ':' + stamp.uid + ':');
      this.onmessage(prefix);
      this.onmessage(bytes);
      this.onclose();
    },
    close() {},
  };
}

const EMBEDDER_MODES = { refuse: 'reject', gone: 'close' };

export class KernelRoutes {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.kernel = undefined;
    this.terminals = new Map();
    this.clockReads = [];
    this.fetched = [];
    this.tree = new Map();
    this.next = 1;
    this.faults = 0;
  }

  transaction(fn) {
    return this.ctx.storage.transactionSync(() => {
      const out = fn();
      if (this.faults > 0) {
        this.faults--;
        throw new Error('SQLITE_IOERR: a transient failure the test asked for');
      }
      return out;
    });
  }

  stored({ name }) {
    const sql = this.ctx.storage.sql;
    const key = new Uint8Array(name.length * 2);
    for (let i = 0; i < name.length; i++) {
      key[2 * i] = name.charCodeAt(i) >> 8;
      key[2 * i + 1] = name.charCodeAt(i) & 0xff;
    }
    const rows = sql.exec('SELECT id, size FROM slicc_nodes WHERE name = ? AND dir = 0', key);
    return rows.toArray().map(({ id, size }) => {
      const parts = sql
        .exec('SELECT data FROM slicc_chunks WHERE node = ? ORDER BY idx', id)
        .toArray()
        .map((row) => new Uint8Array(row.data));
      const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
      let at = 0;
      for (const part of parts) {
        bytes.set(part, at);
        at += part.length;
      }
      return { size, text: new TextDecoder().decode(bytes.subarray(0, size)) };
    });
  }

  async mountTree({ target }) {
    const mounted = (await this.kernel.mounts()).find(
      (entry) => entry.target === target && entry.type === 'tree'
    );
    if (mounted) return mounted;
    const client = await attachKernel(await this.kernel.connect(), { locks: null });
    await client.fs.mkdir(target);
    await client.close();
    const driver = readOnlyTree(this.tree);
    this.treeReads = driver.reads;
    this.treeDriver = driver;
    const spec = { type: 'tree', source: 'fixture', target, options: { ro: '' } };
    return this.kernel.mount(inProcessMount(spec, driver));
  }

  network(doh) {
    const answer = async (url, init) => {
      if (doh && url === doh) {
        const query = new Uint8Array(await new Response(init.body).arrayBuffer());
        this.fetched.push(`${init.method} ${url}`);
        return new Response(dnsAnswer(query), {
          headers: { 'content-type': 'application/dns-message' },
        });
      }
      const body = init.body ? await new Response(init.body).text() : '';
      this.fetched.push(`${init.method} ${url}`);
      return new Response(`${init.method} ${url} ${init.headers.get('x-test')} ${body}\n`, {
        status: url.endsWith('/teapot') ? 418 : 200,
        headers: { 'x-served': 'fixture' },
      });
    };
    return {
      transport: fetchTransport({ fetch: answer, redirect: 'manual' }),
      tlsEngine: compiledTlsEngine(createTlsEngine, tlsWasm),
      ...(doh ? { doh } : {}),
    };
  }

  async boot({
    process,
    waitMs,
    persist,
    localForks,
    memory,
    max,
    network,
    doh,
    commands,
    cdp,
    clock = true,
    leaseFixture = false,
    linkFixture = false,
    loopSignals = false,
  }) {
    this.kernel?.terminate();
    this.leaseClient = undefined;
    const tag = `lease:${crypto.randomUUID()}`;
    const lease = leaseFixture ? await fixtureAdapter() : undefined;
    const started = Date.now();
    const storage = this.ctx.storage;
    const self = () => this.env.PLUMBING.get(this.ctx.id);
    const facades = linkFixture ? { facades: { link: { port: 7400, hook: stampedLink } } } : {};
    this.kernel = await createCloudflareKernel(
      lease
        ? { loader: this.env.LOADER, cdpLease: { tag, adapter: lease.adapter }, ...facades }
        : {
            loader: this.env.LOADER,
            ...facades,
            ...(clock
              ? {
                  clock: () =>
                    self()
                      .now()
                      .then((now) => {
                        this.clockReads.push(now);
                        return now;
                      }),
                }
              : {}),
            processHost: { process, ...(localForks === false ? { localForks: false } : {}) },
            isolates: {
              ...(waitMs ? { waitMs } : {}),
              ...(memory ? { memory } : {}),
              ...(max ? { max } : {}),
            },
            ...(persist
              ? { sql: storage.sql, sqlite: { transaction: (fn) => this.transaction(fn) } }
              : {}),
            ...(network ? { network: this.network(doh) } : {}),
            ...(commands ? { commands: { append: commands } } : {}),
            ...(cdp ? { cdp: fakeBrowser((runtime) => EMBEDDER_MODES[runtime] ?? 'answer') } : {}),
            ...(loopSignals ? { loopSignals: true } : {}),
          }
    );
    await install(this.kernel);
    if (lease)
      this.leaseClient = await attachKernel(await this.kernel.connect({ tag }), { locks: null });
    return { bootMs: Date.now() - started };
  }

  async terminal({ argv }) {
    const id = this.next++;
    const entry = { out: '', ended: undefined, stamps: [] };
    const decoder = new TextDecoder();
    entry.terminal = await this.kernel.openTerminal(argv, {
      cwd: '/',
      onData: (bytes) => {
        const text = decoder.decode(bytes, { stream: true });
        entry.out += text;
        entry.stamps.push([Date.now(), text, this.clockReads.length]);
      },
    });
    entry.terminal.ended.then(
      (ended) => {
        entry.ended = ended;
      },
      (err) => {
        entry.ended = { error: String(err?.message ?? err) };
      }
    );
    this.terminals.set(id, entry);
    return { id, pid: entry.terminal.pid };
  }

  stats() {
    const { isolates, processes, images } = this.kernel;
    return {
      active: isolates.active,
      peak: isolates.peak,
      loads: processes.loads,
      images: images.size,
      held: images.held,
      peakShards: processes.placement.peakShards,
    };
  }

  async handle(path, args) {
    const entry = this.terminals.get(args.id);
    switch (path) {
      case '/kernel/boot':
        return json(await this.boot(args));
      case '/kernel/job-run':
        return json(await this.leaseClient.run(args.argv, { cwd: '/' }));
      case '/kernel/run': {
        const started = Date.now();
        try {
          const result = await this.kernel.run(args.argv, {
            cwd: '/',
            ...(args.stdin !== undefined ? { stdin: args.stdin } : {}),
          });
          return json({ ...result, ms: Date.now() - started });
        } catch (err) {
          return json({ thrown: String(err?.message ?? err), code: err?.code ?? null });
        }
      }
      case '/kernel/runs': {
        const results = await Promise.all(
          args.argvs.map((argv) => this.kernel.run(argv, { cwd: '/' }))
        );
        return json({ results, ...this.stats() });
      }
      case '/kernel/terminal':
        return json(await this.terminal(args));
      case '/kernel/write':
        entry.terminal.write(args.data);
        return json({ ok: true });
      case '/kernel/signal':
        entry.terminal.signal(args.signal);
        return json({ ok: true });
      case '/kernel/output':
        return json({ out: entry.out, ended: entry.ended ?? null, stamps: entry.stamps });
      case '/kernel/connect': {
        const attached = await attachKernel(await this.kernel.connect({ user: args.user }));
        const result = await attached.run(args.argv, { cwd: '/' });
        const decoder = new TextDecoder();
        const decoded = (value) => (typeof value === 'string' ? value : decoder.decode(value));
        const mounts = await attached.mounts();
        attached.close?.();
        return json({
          status: result.status,
          stdout: decoded(result.stdout),
          mounts: mounts.map((entry) => entry.target),
        });
      }
      case '/kernel/connect-limited':
        try {
          const limited = await attachKernel(await this.kernel.connect(args.limits), {
            locks: null,
          });
          try {
            const request = { url: 'https://web.test/', method: 'GET', headers: [] };
            const mount = { type: 'tmpfs', source: 'none', target: '/tmp' };
            if (args.via === 'fetch') await limited.fetch(request);
            if (args.via === 'dial') await limited.dial({ port: 8099 });
            if (args.via === 'mount') await limited.mount(mount);
            if (args.via === 'readdir') return json({ names: await limited.fs.readdir(args.path) });
            if (args.via === 'supports') {
              const names = ['connect-network-false', 'connect-folders', 'connect-sudo-ask'];
              return json({ supports: names.map((name) => this.kernel.supports(name)) });
            }
            if (args.replay) {
              const known = (await this.kernel.users.list()).find((user) => user.name === 'cone');
              const { name, uid } =
                known ?? (await this.kernel.users.add({ name: 'cone', groups: ['sudo'] }));
              const run = await limited.sudoRun({ ...args.replay, user: name, uid });
              return json(await run.ended);
            }
            const { status, stdout, stderr } = await limited.run(args.argv, { cwd: '/' });
            return json({ status, stdout, stderr });
          } finally {
            await limited.close();
          }
        } catch (err) {
          return json({ thrown: String(err?.message ?? err), name: err?.name, code: err?.code });
        }
      case '/kernel/serve-cdp': {
        const attached = await attachKernel(await this.kernel.connect(), { locks: null });
        await attached.serveCdp(
          fakeBrowser(() => args.mode),
          args.runtime ? { runtime: args.runtime } : {}
        );
        return json({ ok: true });
      }
      case '/kernel/file-write':
        try {
          await this.kernel.writeFile(args.path, args.data);
          return json({ ok: true });
        } catch (err) {
          return json({ thrown: String(err?.message ?? err), code: err?.code ?? null });
        }
      case '/kernel/flush-fault':
        this.faults = args.times;
        return json({ ok: true });
      case '/kernel/client-write': {
        const attached = await attachKernel(await this.kernel.connect(), { locks: null });
        const started = Date.now();
        const outcome = await Promise.race([
          attached.fs.writeFile(args.path, args.data).then(
            () => ({ ok: true }),
            (err) => ({ error: String(err?.message ?? err), code: err?.code ?? null })
          ),
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), args.waitMs)),
        ]);
        attached.close();
        return json({ ...outcome, ms: Date.now() - started });
      }
      case '/kernel/stored':
        return json({ files: this.stored(args) });
      case '/kernel/file-read':
        try {
          return json({ data: new TextDecoder().decode(await this.kernel.readFile(args.path)) });
        } catch (err) {
          return json({ error: String(err?.code ?? err?.message ?? err) });
        }
      case '/kernel/forks': {
        const { forks } = this.kernel.processes;
        return json({
          held: forks.size,
          fetched: forks.fetched,
          taken: forks.taken,
          placement: this.kernel.processes.placement.describe(),
        });
      }
      case '/kernel/mount-tree':
        return json(await this.mountTree(args));
      case '/kernel/tree-put':
        this.tree.set(args.path, Uint8Array.from(args.bytes));
        this.treeDriver?.invalidate?.(args.path);
        return json({ ok: true });
      case '/kernel/tree-drop': {
        const dropped = this.tree.delete(args.path);
        this.treeDriver?.invalidate?.(args.path);
        return json({ dropped });
      }
      case '/kernel/tree-reads':
        return json({ reads: this.treeReads.splice(0) });
      case '/kernel/fetched':
        return json({ fetched: this.fetched.splice(0) });
      case '/kernel/instantiate': {
        const bytes = Uint8Array.from(args.bytes);
        const made = await WebAssembly.instantiate(bytes, {}).then(
          (result) => Object.keys(result).sort(),
          (err) => String(err?.message ?? err)
        );
        return json({ made, patched: WebAssembly.instantiate.name });
      }
      case '/kernel/clock-reads':
        return json({ reads: this.clockReads.splice(0) });
      case '/kernel/timers':
        return json({ pending: pendingTimers() });
      case '/kernel/stats':
        return json(this.stats());
      case '/kernel/terminate':
        this.kernel.terminate();
        return json(this.stats());
      default:
        return json({ error: 'unknown route' }, 404);
    }
  }
}
