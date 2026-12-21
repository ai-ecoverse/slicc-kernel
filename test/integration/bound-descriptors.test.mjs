import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixtures = new URL('./fixtures/', import.meta.url);
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const TIMEOUT = { timeout: 900_000 };

const ASYNC_HOLDER = `export default async function main(ctx) {
  const [, path, dir, mode] = ctx.argv;
  const append = mode === 'append';
  const enc = (s) => new TextEncoder().encode(s);
  const wait = async (name) => {
    while (!(await ctx.fs.exists(dir + '/' + name))) await new Promise((r) => setTimeout(r, 5));
  };
  const tried = async (op) => {
    try {
      return (await op()) ?? 'ok';
    } catch (err) {
      return String(err?.code ?? err);
    }
  };
  const f = await ctx.open(path, append ? { write: true, append: true } : { read: true, write: true });
  await f.write(0, enc(append ? 'A1' : 'HELD-1'));
  await f.sync();
  await ctx.fs.writeFile(dir + '/opened', '');
  await wait('made');
  const w = await tried(async () => void (await f.write(6, enc(append ? 'A2' : 'H2')), await f.sync()));
  await ctx.fs.writeFile(dir + '/wrote', '');
  await wait('go');
  const r = append ? 'none' : await tried(async () => new TextDecoder().decode(await f.read(0, 64)));
  const c = await tried(() => f.close());
  await ctx.fs.writeFile(dir + '/closed', 'write=' + w + ' read=' + r + ' close=' + c);
}
`;

const SYNC_HOLDER = `export default async function main(ctx) {
  const [, path, dir, mode] = ctx.argv;
  const append = mode === 'append';
  const s = ctx.sync;
  const enc = (t) => new TextEncoder().encode(t);
  const nap = new Int32Array(new SharedArrayBuffer(4));
  const wait = (name) => {
    while (!s.fs.exists(dir + '/' + name)) Atomics.wait(nap, 0, 0, 5);
  };
  const tried = (op) => {
    try {
      return op() ?? 'ok';
    } catch (err) {
      return String(err?.code ?? err);
    }
  };
  const f = s.open(path, append ? { write: true, append: true } : { read: true, write: true });
  f.write(0, enc(append ? 'A1' : 'HELD-1'));
  f.sync();
  s.fs.writeFile(dir + '/opened', '');
  wait('made');
  const w = tried(() => void (f.write(6, enc(append ? 'A2' : 'H2')), f.sync()));
  s.fs.writeFile(dir + '/wrote', '');
  wait('go');
  const r = append ? 'none' : tried(() => new TextDecoder().decode(f.read(0, 64)));
  const c = tried(() => f.close());
  s.fs.writeFile(dir + '/closed', 'write=' + w + ' read=' + r + ' close=' + c);
}
`;

const PYTHON = (dir, threaded, append) =>
  [
    'import os, time, threading',
    `d = '${dir}'`,
    append
      ? "fd = os.open(d + '/real/k', os.O_WRONLY | os.O_APPEND)"
      : "fd = os.open(d + '/real/k', os.O_RDWR)",
    append ? "os.write(fd, b'A1')" : "os.write(fd, b'HELD-1')",
    'os.fsync(fd)',
    "open(d + '/opened', 'w').close()",
    'def wait(name):',
    '    while not os.path.exists(d + "/" + name): time.sleep(0.005)',
    'def tried(op):',
    '    try:',
    '        return op()',
    '    except OSError as e:',
    "        return 'errno%d' % e.errno",
    "wait('made')",
    'out = {}',
    append
      ? "def late(): out['w'] = tried(lambda: (os.write(fd, b'A2'), os.fsync(fd)) and 'ok')"
      : "def late(): out['w'] = tried(lambda: (os.pwrite(fd, b'H2', 6), os.fsync(fd)) and 'ok')",
    threaded ? 't = threading.Thread(target=late); t.start(); t.join()' : 'late()',
    "open(d + '/wrote', 'w').close()",
    "wait('go')",
    append ? "r = 'none'" : 'r = tried(lambda: os.pread(fd, 64, 0).decode())',
    "c = tried(lambda: os.close(fd) or 'ok')",
    "open(d + '/closed', 'w').write('write=%s read=%s close=%s' % (out['w'], r, c))",
  ].join('\n');

const BASH = (dir, append) =>
  `exec 3${append ? '>>' : '<>'}${dir}/real/k; printf ${append ? 'A1' : 'HELD-1'} >&3; : > ${dir}/opened; until [ -e ${dir}/made ]; do :; done; printf ${append ? 'A2' : 'H2'} >&3 2>/dev/null; w=$?; : > ${dir}/wrote; until [ -e ${dir}/go ]; do :; done; exec 3>&-; printf write=$w > ${dir}/closed`;

async function install(kernel, name, skip) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    if (skip?.test(rel)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function rootOf(t, backend) {
  if (backend === 'memory') return memoryRoot();
  const { sqliteRoot } = await import('../../src/cloudflare/sqlite-root.ts');
  const { sqlStorage } = await import('./cf/sqlite-root-adapter.mjs');
  const sql = sqlStorage();
  t.after(() => sql.close());
  return sqliteRoot(sql);
}

async function booted(t, backend, options, python) {
  const root = await rootOf(t, backend);
  const meta = new MemoryMeta();
  const kernel = await createNodeKernel({ root, meta, users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  if (python) await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  for (const file of ['package.json', 'bin/copytest.wasm'])
    await kernel.writeFile(
      `/node_modules/copytest/${file}`,
      await readFile(new URL(`copytest/${file}`, fixtures))
    );
  for (const [name, source] of [
    ['holder', ASYNC_HOLDER],
    ['syncholder', SYNC_HOLDER],
  ]) {
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ name, slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } })
    );
    await kernel.writeFile(`/node_modules/${name}/main.mjs`, source);
  }
  const peer = new OpfsFs(root, meta);
  return { root, kernel, peer, n: 0, bash: (s) => kernel.run(['bash', '-c', s], { cwd: '/' }) };
}

async function dirOf(root, path, create = false) {
  let at = root;
  for (const part of path.split('/').filter(Boolean))
    at = await at.getDirectoryHandle(part, { create });
  return at;
}

async function stored(root, path) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  try {
    const dir = await dirOf(root, path.slice(0, path.lastIndexOf('/')));
    return await (await (await dir.getFileHandle(name)).getFile()).text();
  } catch (err) {
    return err?.name === 'NotFoundError' ? 'absent' : String(err);
  }
}

async function put(root, path, text) {
  const dir = await dirOf(root, path.slice(0, path.lastIndexOf('/')), true);
  const file = await dir.getFileHandle(path.slice(path.lastIndexOf('/') + 1), { create: true });
  const w = await file.createWritable();
  await w.write(text);
  await w.close();
}

async function until(root, path) {
  for (let i = 0; i < 24000; i++) {
    if ((await stored(root, path)) !== 'absent') return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`${path} never appeared`);
}

const ok = async (k, script) => {
  const r = await k.bash(script);
  assert.equal(r.status, 0, `${script}: ${r.stderr}`);
};

const settle = () => new Promise((r) => setTimeout(r, 1100));

const pageRm = async (k, d) => (await dirOf(k.root, `${d}/real`)).removeEntry('k');

async function copying(k, d, move) {
  const dir = await dirOf(k.root, `${d}/real`);
  const protos = [dir, await dir.getFileHandle('k')].map((h) => Object.getPrototypeOf(h));
  const own = protos.map((proto) => Object.getOwnPropertyDescriptor(proto, 'move'));
  for (const proto of protos)
    proto.move = async () => {
      throw new DOMException('entries are copied', 'NotSupportedError');
    };
  try {
    await move();
  } finally {
    for (const [i, proto] of protos.entries()) Object.defineProperty(proto, 'move', own[i]);
  }
}

const EVENTS = [
  ['nothing happens to the file', false, async () => undefined, 'HELD-1H2'],
  ['the page removes it', true, pageRm, 'absent'],
  [
    'the page removes it and writes a new one',
    true,
    async (k, d) => {
      await pageRm(k, d);
      await put(k.root, `${d}/real/k`, 'OUTSIDE-NEW');
    },
    'OUTSIDE-NEW',
  ],
  [
    'the page removes it and printf > makes the name again',
    true,
    async (k, d) => {
      await pageRm(k, d);
      await ok(k, `printf PLAIN-NEW > ${d}/real/k`);
    },
    'PLAIN-NEW',
  ],
  [
    'the page removes it and set -C makes the name again',
    true,
    async (k, d) => {
      await pageRm(k, d);
      await ok(k, `set -C; printf EXCL-NEW > ${d}/real/k`);
    },
    'EXCL-NEW',
  ],
  [
    'the page removes it and path_copy_file copies onto the name exclusively',
    true,
    async (k, d) => {
      await pageRm(k, d);
      const r = await k.kernel.run(['copytest', 'copy', `${d}/src`, `${d}/real/k`, '644', '1'], {
        cwd: '/',
      });
      assert.match(`${r.stdout}${r.stderr}`, /: ok$/m);
    },
    'COPIED',
  ],
  [
    'the page removes it and another frontend renames a file onto the name',
    true,
    async (k, d) => {
      await pageRm(k, d);
      await ok(k, `printf PEER-NEW > ${d}/y`);
      await k.peer.rename(`${d}/y`, `${d}/real/k`);
      await settle();
    },
    'PEER-NEW',
  ],
  [
    'the page removes it and writes a new one, and printf >> appends to the new one by name',
    true,
    async (k, d) => {
      await pageRm(k, d);
      await put(k.root, `${d}/real/k`, 'OUTSIDE-NEW');
      await ok(k, `printf APP >> ${d}/real/k`);
    },
    'OUTSIDE-NEWAPP',
  ],
  [
    'rm unlinks it and the page writes a new file at its name',
    false,
    async (k, d) => {
      await ok(k, `rm ${d}/real/k`);
      await put(k.root, `${d}/real/k`, 'OUTSIDE-NEW');
    },
    'OUTSIDE-NEW',
  ],
  [
    'mv renames it and printf > makes the name again',
    false,
    async (k, d) => {
      await ok(k, `mv ${d}/real/k ${d}/real/m && printf PLAIN-NEW > ${d}/real/k`);
      return `${d}/real/m`;
    },
    'PLAIN-NEW',
  ],
  [
    'mv renames its directory and the name is made again',
    false,
    async (k, d) => {
      await ok(k, `mv ${d}/real ${d}/moved && mkdir ${d}/real && printf PLAIN-NEW > ${d}/real/k`);
      return `${d}/moved/k`;
    },
    'PLAIN-NEW',
  ],
  [
    'another frontend renames its directory and the name is made again',
    false,
    async (k, d) => {
      await k.peer.rename(`${d}/real`, `${d}/moved`);
      await settle();
      await ok(k, `mkdir ${d}/real && printf PLAIN-NEW > ${d}/real/k`);
      return `${d}/moved/k`;
    },
    'PLAIN-NEW',
  ],
  [
    'with native moves switched off so it has to copy, mv moves its directory onto an empty one and the name is made again',
    false,
    async (k, d) => {
      await ok(k, `mkdir ${d}/moved`);
      await copying(k, d, () => ok(k, `mv -T ${d}/real ${d}/moved`));
      await ok(k, `mkdir ${d}/real && printf PLAIN-NEW > ${d}/real/k`);
      return `${d}/moved/k`;
    },
    'PLAIN-NEW',
  ],
  [
    'with native moves switched off so it has to copy, another frontend moves its directory onto an empty one and the name is made again',
    true,
    async (k, d) => {
      await ok(k, `mkdir ${d}/moved`);
      await copying(k, d, () => k.peer.rename(`${d}/real`, `${d}/moved`));
      await settle();
      await ok(k, `mkdir ${d}/real && printf PLAIN-NEW > ${d}/real/k`);
      return `${d}/moved/k`;
    },
    'PLAIN-NEW',
  ],
];

const RW = {
  js: { ok: 'write=ok read=HELD-1H2 close=ok', stale: 'write=ESTALE read=HELD-1H2 close=ESTALE' },
  python: { ok: 'write=ok read=HELD-1H2 close=ok', stale: /^write=errno72 / },
  pthread: { ok: 'write=ok read=HELD-1H2 close=ok', stale: 'write=errno72 read=errno72 close=ok' },
  bash: { ok: 'write=0', stale: /^write=[01]$/ },
};
RW.jssync = RW.js;

const APPENDING = {
  js: { ok: 'write=ok read=none close=ok', stale: /^write=ESTALE read=none close=(ok|ESTALE)$/ },
  python: { ok: 'write=ok read=none close=ok', stale: /^write=errno72 / },
  pthread: { ok: 'write=ok read=none close=ok', stale: /^write=errno72 / },
  bash: { ok: 'write=0', stale: /^write=[01]$/ },
};
APPENDING.jssync = APPENDING.js;

function argvOf(holder, dir, append) {
  const mode = append ? 'append' : 'rw';
  if (holder === 'js') return ['holder', `${dir}/real/k`, dir, mode];
  if (holder === 'jssync') return ['syncholder', `${dir}/real/k`, dir, mode];
  if (holder === 'bash') return ['bash', '-c', BASH(dir, append)];
  return ['python3', '-c', PYTHON(dir, holder === 'pthread', append)];
}

async function row(k, holder, event, append) {
  const dir = `/home/r${k.n++}`;
  await ok(
    k,
    `mkdir -p ${dir}/real && printf COPIED > ${dir}/src && printf ORIGINAL > ${dir}/real/k`
  );
  const held = k.kernel.run(argvOf(holder, dir, append), { cwd: '/' });
  await until(k.root, `${dir}/opened`);
  const elsewhere = await event(k, dir);
  await k.kernel.writeFile(`${dir}/made`, '');
  await until(k.root, `${dir}/wrote`);
  await k.kernel.writeFile(`${dir}/go`, '');
  const h = await held;
  assert.equal(h.status, 0, h.stderr);
  return {
    at: await stored(k.root, `${dir}/real/k`),
    moved: elsewhere ? await stored(k.root, elsewhere) : undefined,
    old: await stored(k.root, `${dir}/closed`),
  };
}

const told = (want, got) =>
  (typeof want === 'string' ? want === got : want.test(got)) ? 'as expected' : got;

function rewritten(at, append) {
  if (!append) return at;
  return at === 'HELD-1H2' ? 'ORIGINALA1A2' : at;
}

async function rows(k, holder, append, events) {
  const outcome = (append ? APPENDING : RW)[holder];
  const got = [];
  const want = [];
  for (const [what, stale, event, at] of events) {
    const r = await row(k, holder, event, append);
    const followed = !stale && r.moved !== undefined;
    got.push({ what, at: r.at, moved: r.moved, old: told(outcome[stale ? 'stale' : 'ok'], r.old) });
    want.push({
      what,
      at: rewritten(at, append),
      moved:
        r.moved === undefined
          ? undefined
          : followed
            ? append
              ? 'ORIGINALA1A2'
              : 'HELD-1H2'
            : append
              ? 'ORIGINALA1'
              : 'HELD-1AL',
      old: 'as expected',
    });
  }
  assert.deepEqual(got, want);
}

const RUNTIMES = [
  ['Emscripten glue', {}],
  ['Emscripten kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];

const HOLDERS = [
  ['a JS program through ctx.open', 'js'],
  ['a JS program through ctx.sync.open', 'jssync'],
  ['bash through exec 3<>', 'bash'],
  ['a WASI program', 'python'],
  ['a WASI program from a pthread', 'pthread'],
];

for (const [runtime, options] of RUNTIMES)
  for (const [who, holder] of HOLDERS) {
    if (runtime === 'JSPI' && holder.startsWith('js')) continue;
    test(`${runtime}, on the memory root: ${who} reads and writes only the file its descriptor opened: after the page removes it, replaces it, or another frontend copies it away, the descriptor answers ESTALE and the file now at its name keeps its bytes; after a rename, an rm, a directory move or this kernel's copy of the directory the descriptor keeps writing its own file; printf >> by name appends to the file at the name (#2449, #2675, #2676)`, {
      ...TIMEOUT,
      skip: runtime === 'JSPI' && !JSPI && 'this Node has no WebAssembly.Suspending (JSPI)',
    }, async (t) => {
      const k = await booted(t, 'memory', options, holder.startsWith('p'));
      await rows(k, holder, false, EVENTS);
    });
  }

const APPEND_EVENTS = EVENTS.filter(([what]) =>
  /nothing happens|writes a new one$|renames its directory|moves its directory onto/.test(what)
);

for (const [who, holder] of [
  ['a JS program through ctx.open', 'js'],
  ['a JS program through ctx.sync.open', 'jssync'],
  ['bash through exec 3>>', 'bash'],
  ['a WASI program', 'python'],
  ['a WASI program from a pthread', 'pthread'],
])
  test(
    `Emscripten glue, on the memory root: ${who} appending with O_APPEND appends to the end of the file its descriptor opened, after its directory is moved and its name made again, and answers ESTALE once the page replaced it (#2449)`,
    TIMEOUT,
    async (t) => {
      const k = await booted(t, 'memory', {}, holder.startsWith('p'));
      await rows(k, holder, true, APPEND_EVENTS);
    }
  );

for (const [who, holder] of [
  ['a JS program through ctx.open', 'js'],
  ['bash through exec 3<>', 'bash'],
  ['a WASI program', 'python'],
])
  test(
    `Emscripten glue, on the SQLite root, which writes whole files: ${who} reads and writes only the file its descriptor opened, as on the memory root (#2449, #2675, #2676)`,
    TIMEOUT,
    async (t) => {
      const k = await booted(t, 'SQLite', {}, holder === 'python');
      await rows(k, holder, false, EVENTS);
    }
  );
