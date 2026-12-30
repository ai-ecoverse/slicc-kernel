import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { freshInode, MemoryMeta } from '../../src/fs/meta.ts';
import { dirNode, fileNode, namedRoot, namedStore, putNode } from './named-root.mjs';

const IDLE_TICKS = 6;
const TICK_MS = 5;
const MOST_TICKS = 400;
const WAITS = 'meta.under /.slicc-renames';
const UID = 1000;
const TOP = '/srv/work';
const LIST = [TOP, '/usr', '/bin', '/etc', '/node_modules'];
const MADE = new Set(['create', 'exclusive', 'mkdir']);
const BY_FOLDER = new Set(['remove', 'rename onto', 'stat', 'list']);
const LOOKS = new Set(['stat', 'list']);

export const KINDS = {
  'a folder of root’s takes the place of its folder': {
    fits: () => true,
    names: ({ rename }, d) => ({
      away: async () => {
        await rename(`${d}/a`, `${d}/b`);
        await rename(`${d}/theirs`, `${d}/a`);
      },
      back: async () => {
        await rename(`${d}/a`, `${d}/theirs`);
        await rename(`${d}/b`, `${d}/a`);
      },
    }),
  },
  'a file of root’s takes its place': {
    fits: (op) => !BY_FOLDER.has(op),
    names: ({ rename }, d, leaf) => ({
      away: async () => {
        if (leaf === 'f') await rename(`${d}/a/f`, `${d}/a/f1`);
        await rename(`${d}/a/v`, `${d}/a/${leaf}`);
      },
      back: async () => {
        await rename(`${d}/a/${leaf}`, `${d}/a/v`);
        if (leaf === 'f') await rename(`${d}/a/f1`, `${d}/a/f`);
      },
    }),
  },
  'a file of root’s replaces it and is removed': {
    fits: (op) => op === 'read' || op === 'start',
    bare: true,
    names: ({ rename, rm }, d) => ({
      away: () => rename(`${d}/a/v`, `${d}/a/f`),
      back: () => rm(`${d}/a/f`),
    }),
  },
};

const JS = `
const text = (v) => (v instanceof Uint8Array ? new TextDecoder().decode(v) : v);
const put = async (c, path, how) => {
  const f = await c.open(path, { write: true, ...how });
  try { await f.write(0, new TextEncoder().encode('new')); } finally { await f.close(); }
};
const OPS = {
  read: (c, d) => c.fs.readFile(d + '/a/f'),
  write: (c, d) => c.fs.writeFile(d + '/a/f', 'new'),
  'write in place': (c, d) => put(c, d + '/a/f', {}),
  append: (c, d) => put(c, d + '/a/f', { append: true }),
  create: (c, d) => c.fs.writeFile(d + '/a/new', 'new'),
  exclusive: (c, d) => put(c, d + '/a/new', { create: true, exclusive: true }),
  mkdir: (c, d) => c.fs.mkdir(d + '/a/new'),
  chmod: (c, d) => c.fs.chmod(d + '/a/f', 0o666),
  times: (c, d) => c.fs.utimes(d + '/a/f', 1000, 2000),
  remove: (c, d) => c.fs.unlink(d + '/a/f'),
  'rename onto': (c, d) => c.fs.rename(d + '/mine', d + '/a/f'),
  stat: async (c, d) => 'size ' + (await c.fs.stat(d + '/a/f')).size,
  list: async (c, d) => (await c.fs.readdir(d + '/a')).join(),
};
export default async (ctx) => {
  const [, how, op, ...dirs] = ctx.argv;
  const c = how === 'sync' ? ctx.sync : ctx;
  const said = [];
  for (const d of dirs)
    try { said.push('ok ' + (text(await OPS[op](c, d)) ?? '')); } catch (e) { said.push(String(e.code ?? e)); }
  await ctx.write(1, said.join('\\n') + '\\n');
};`;

const PYTHON = `
import os, sys
def put(path, flags):
    fd = os.open(path, flags, 0o644)
    try: os.write(fd, b'new')
    finally: os.close(fd)
W, C = os.O_WRONLY, os.O_CREAT
OPS = {
  'read': lambda d: open(d + '/a/f').read(),
  'write': lambda d: put(d + '/a/f', W | C | os.O_TRUNC),
  'write in place': lambda d: put(d + '/a/f', W),
  'append': lambda d: put(d + '/a/f', W | C | os.O_APPEND),
  'create': lambda d: put(d + '/a/new', W | C),
  'exclusive': lambda d: put(d + '/a/new', W | C | os.O_EXCL),
  'mkdir': lambda d: os.mkdir(d + '/a/new'),
  'chmod': lambda d: os.chmod(d + '/a/f', 0o666),
  'times': lambda d: os.utime(d + '/a/f', (1, 2)),
  'remove': lambda d: os.unlink(d + '/a/f'),
  'rename onto': lambda d: os.rename(d + '/mine', d + '/a/f'),
  'stat': lambda d: 'size ' + str(os.stat(d + '/a/f').st_size),
  'list': lambda d: ','.join(sorted(os.listdir(d + '/a'))),
}
for d in sys.argv[2:]:
    try: print('ok', OPS[sys.argv[1]](d) or '')
    except OSError as e: print(e.strerror)
`;

const SHELL = `op=$1; shift; exec 2>&1
case $op in exclusive) set -C;; esac
for d; do
  case $op in
    read) cat $d/a/f;;
    write) printf new > $d/a/f;;
    'write in place') printf new 1<> $d/a/f;;
    append) printf new >> $d/a/f;;
    create|exclusive) printf new > $d/a/new;;
    mkdir) mkdir $d/a/new;;
    chmod) chmod 666 $d/a/f;;
    times) touch -c -d @2 $d/a/f;;
    remove) rm -f $d/a/f;;
    'rename onto') mv -f $d/mine $d/a/f;;
    copy) cp $d/a/f $d/got;;
    stat) echo size $(stat -L -c %s $d/a/f);;
    list) echo $(ls $d/a);;
    start) $d/a/f;;
  esac
  echo "@@$?"
done`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $sizes (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 16) "a/f")
  (data (i32.const 32) "new")
  (func $io (param $fd i32) (param $at i32) (param $len i32) (param $out i32) (result i32)
    (i32.store (i32.const 72) (local.get $at))
    (i32.store (i32.const 76) (local.get $len))
    (if (result i32) (local.get $out)
      (then (call $write (local.get $fd) (i32.const 72) (i32.const 1) (i32.const 80)))
      (else (call $read (local.get $fd) (i32.const 72) (i32.const 1) (i32.const 80)))))
  (func (export "_start") (local $r i32) (local $w i32)
    (drop (call $sizes (i32.const 84) (i32.const 88)))
    (local.set $w (i32.gt_u (i32.load (i32.const 84)) (i32.const 1)))
    (local.set $r (call $open (i32.const 3) (i32.const 0) (i32.const 16) (i32.const 3) (i32.const 0)
      (select (i64.const 64) (i64.const 2) (local.get $w)) (i64.const 0) (i32.const 0) (i32.const 64)))
    (if (local.get $r) (then (call $exit (local.get $r))))
    (if (local.get $w)
      (then (call $exit (call $io (i32.load (i32.const 64)) (i32.const 32) (i32.const 3) (i32.const 1)))))
    (local.set $r (call $io (i32.load (i32.const 64)) (i32.const 128) (i32.const 64) (i32.const 0)))
    (if (local.get $r) (then (call $exit (local.get $r))))
    (drop (call $io (i32.const 1) (i32.const 128) (i32.load (i32.const 80)) (i32.const 1)))))`;

export const decoded = (v) => (v instanceof Uint8Array ? new TextDecoder().decode(v) : (v ?? ''));
const said = (run) => run.then((v) => `ok ${decoded(v)}`).catch((err) => String(err.code ?? err));
const output = async (client, argv, cwd = '/') => {
  const { stdout, stderr } = await client.run(argv, { cwd });
  return stdout + stderr;
};
const each = (ops) => (client, op, dirs) =>
  dirs.reduce(
    async (all, d) => [...(await all), await said(Promise.resolve(ops[op](client, d)))],
    Promise.resolve([])
  );
const lines = (argv) => async (client, op, dirs) =>
  (await output(client, argv(op, dirs))).trimEnd().split('\n');
const shell = async (client, op, dirs) => {
  const text = await output(client, ['bash', '-c', SHELL, 'bash', op, ...dirs]);
  return text.split(/@@\d+\n/).slice(0, -1);
};
const client = each({
  read: (c, d) => c.fs.readFile(`${d}/a/f`),
  write: (c, d) => c.fs.writeFile(`${d}/a/f`, 'new'),
  create: (c, d) => c.fs.writeFile(`${d}/a/new`, 'new'),
  mkdir: (c, d) => c.fs.mkdir(`${d}/a/new`),
  remove: (c, d) => c.fs.rm(`${d}/a/f`),
  'rename onto': (c, d) => c.fs.rename(`${d}/mine`, `${d}/a/f`),
  stat: async (c, d) => `size ${(await c.fs.stat(`${d}/a/f`)).size}`,
  list: async (c, d) => (await c.fs.readdir(`${d}/a`)).join(),
  start: (c, d) => output(c, [`${d}/a/f`]),
});
const wasi = each({
  read: (c, d) => output(c, ['open-wasi'], d),
  'write in place': (c, d) => output(c, ['open-wasi', 'write'], d),
});

const python = lines((op, dirs) => ['python3', '-c', PYTHON, op, ...dirs]);
const js = (how) => lines((op, dirs) => ['open-js', how, op, ...dirs]);
const ASYNC = { emscripten: 'kernel', blocking: 'async' };
export const ROUTES = {
  'a client': {
    run: client,
    ops: ['read', 'write', 'create', 'mkdir', 'remove', 'rename onto', 'stat', 'list', 'start'],
    gaps: [1, 3, 8],
  },
  'a JS program': {
    run: js('async'),
    ops: [
      ...['read', 'write', 'write in place', 'append', 'create', 'exclusive', 'mkdir', 'chmod'],
      ...['times', 'remove', 'rename onto', 'stat', 'list'],
    ],
    gaps: [3],
  },
  'a JS program through ctx.sync': {
    run: js('sync'),
    ops: ['read', 'write in place', 'create', 'list'],
    gaps: [3],
  },
  'a WASI program': { run: wasi, ops: ['read', 'write in place'], gaps: [3] },
  'a WASIX program': {
    run: python,
    ops: ['read', 'create', 'times'],
    gaps: [5],
    packages: ['wasix-python'],
  },
  'an Emscripten program with the glue': {
    run: shell,
    ops: ['read', 'write', 'start'],
    gaps: [5],
  },
  'an Emscripten program run by the kernel': {
    run: shell,
    ops: ['append', 'exclusive', 'copy'],
    gaps: [5],
    options: { emscripten: 'kernel' },
  },
  'an Emscripten program on the async (JSPI) host': {
    run: shell,
    ops: ['read', 'write'],
    gaps: [5],
    options: ASYNC,
  },
  'a WASIX program on the async (JSPI) host': {
    run: python,
    ops: ['write'],
    gaps: [5],
    options: ASYNC,
    packages: ['wasix-python'],
  },
};

const STORE = [
  'get',
  'fresh',
  'under',
  'links',
  'update',
  'updateMany',
  'move',
  'moveIfVacant',
  'remove',
];
export const stepped = (store, step) =>
  new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      if (!STORE.includes(key)) return value.bind(target);
      return async (...args) => {
        const names = [args[0]].flat().map((p) => p?.path ?? p);
        await step(`meta.${key} ${names.join(' ')}`);
        return value.apply(target, args);
      };
    },
  });

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

async function command(kernel, name, described, file, bytes) {
  const manifest = { name, slicc: { commands: { [name]: described } } };
  await kernel.writeFile(`/node_modules/${name}/package.json`, JSON.stringify(manifest));
  await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
}

export async function installPrograms(kernel, packages = []) {
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  const mod = (await wabtInit()).parseWat('open-wasi.wat', WASI);
  const bytes = new Uint8Array(mod.toBinary({}).buffer);
  mod.destroy();
  await command(kernel, 'open-js', { abi: 'js', module: 'main.mjs' }, 'main.mjs', JS);
  await command(kernel, 'open-wasi', { abi: 'wasi', wasm: 'main.wasm' }, 'main.wasm', bytes);
}

export async function twoTabs(t, { options = {}, packages = [], stores } = {}) {
  const disk = namedStore();
  const [store, storeBeside] = stores ?? Array(2).fill(new MemoryMeta());
  const state = { runs: [], current: -1, stopped: 0, busy: 0 };
  const swap = async (run, act) => {
    state.stopped++;
    let done = false;
    const before = run.pending ?? Promise.resolve();
    run.pending = before
      .then(() => (run.failed ? undefined : act()))
      .catch(() => {
        run.failed = true;
      })
      .finally(() => {
        done = true;
      });
    for (let idle = 0, last = -1, n = 0; !done && idle < IDLE_TICKS && n < MOST_TICKS; n++) {
      await Promise.race([run.pending, sleep(TICK_MS)]);
      idle = state.busy === last ? idle + 1 : 0;
      last = state.busy;
    }
    state.stopped--;
  };
  const step = async (label) => {
    if (state.stopped > 0) state.busy++;
    const { runs } = state;
    for (let i = state.current + 1; i < runs.length; i++)
      if (`${label}/`.includes(`${runs[i].dir}/`) || label.includes(`${runs[i].dir} `)) {
        state.current = i;
        break;
      }
    const run = runs[state.current];
    if (!run || run.over) return;
    if (run.from && run.steps === 0 && !label.startsWith(run.from)) return;
    const act = run.swaps.get(++run.steps);
    if (act) await swap(run, act);
  };
  const beside = async (label) => {
    if (label !== WAITS) state.busy++;
  };
  setTestRootChannel(`slicc-kernel-dirs:opened-${crypto.randomUUID()}`);
  const users = { users: 'enforce', ranged: true, onDenial: () => {} };
  const kernel = await createNodeKernel({
    root: namedRoot(disk, step),
    meta: stepped(store, step),
    ...users,
    ...options,
  });
  t.after(() => kernel.terminate());
  const other = await createNodeKernel({
    root: namedRoot(disk, beside),
    meta: stepped(storeBeside, beside),
    ...users,
  });
  t.after(() => other.terminate());
  setTestRootChannel(undefined);
  await installPrograms(kernel, packages);
  await kernel.users.add({ name: 'cone' });
  await kernel.run(['mkdir', '-p', TOP], { cwd: '/' });
  await kernel.run(['chown', 'cone', TOP], { cwd: '/' });
  const connect = async (on, folders) =>
    attachKernel(await on.connect({ user: 'cone', ...(folders && { folders: LIST }) }));
  return {
    ...{ kernel, other, disk, store, state },
    mover: (await connect(other)).fs,
    admin: (await attachKernel(await other.connect({}))).fs,
    connect: (folders) => connect(kernel, folders),
  };
}

const modeOf = (op) => (op === 'start' ? 0o700 : 0o600);
const body = (op, what) => (op === 'start' ? `#!/usr/bin/echo ${what}\n` : what);

async function prepared({ disk, store }, dir, op, bare) {
  const me = { uid: UID, gid: UID };
  const root = { uid: 0, gid: 0 };
  const open = op === 'start' ? 0o755 : 0o644;
  const shut = LOOKS.has(op) ? 0o700 : 0o755;
  const put = async (path, node, row) => {
    putNode(disk, `${dir}${path}`, node);
    if (row)
      await store.update(`${dir}${path}`, () => ({
        path: `${dir}${path}`,
        ino: freshInode(path),
        ...row,
      }));
  };
  const file = (what) => fileNode(body(op, what));
  await put('', dirNode(), { ...me, mode: 0o755 });
  await put('/a', dirNode(), { ...me, mode: 0o755 });
  await put('/theirs', dirNode(), { ...root, mode: shut });
  await put('/mine', file('mine'), { ...me, mode: open });
  await put('/a/f', file('mine'), bare ? undefined : { ...me, mode: open });
  for (const path of ['/a/v', '/theirs/f', '/theirs/z'])
    await put(path, file('theirs'), { ...root, mode: modeOf(op) });
}

async function changesAt({ admin, store }, { dir, op, removed, answer }) {
  const found = [];
  if (answer?.includes('theirs')) found.push('the answer is not from its own file');
  if (LOOKS.has(op) && /size 6|\bz\b/.test(answer))
    found.push('the answer is not from its own folder');
  const isFolder = async (path) => (await admin.lstat(path).catch(() => undefined))?.isDirectory;
  const files = [];
  for (const at of ['a', 'b', 'theirs']) {
    if (!(await isFolder(`${dir}/${at}`))) continue;
    for (const name of await admin.readdir(`${dir}/${at}`)) {
      const path = `${dir}/${at}/${name}`;
      const { uid, gid, mode } = await admin.lstat(path);
      if (uid === UID && decoded(await admin.readFile(path).catch(() => '')) !== body(op, 'theirs'))
        continue;
      const [row] = await (store.fresh ?? store.get).call(store, [path]);
      const text = decoded(await admin.readFile(path).catch(() => 'a folder'));
      const touched = row?.atimeMs === undefined ? '' : ' touched';
      files.push(`${uid}:${gid} ${(mode & 0o777).toString(8)} ${text}${touched}`);
    }
  }
  const same = `0:0 ${modeOf(op).toString(8)} ${body(op, 'theirs')}`;
  const changed = files.filter((one) => one !== same);
  if (changed.length > 0) found.push(`files of root’s are now: ${changed.join(', ')}`);
  if (!removed && files.length !== 3) found.push(`root has ${files.length} files`);
  const got = await admin.readFile(`${dir}/got`).then(decoded, () => '');
  if (got.includes('theirs')) found.push('the copy is not of its own file');
  return found;
}

let batches = 0;
export async function inOrders(tabs, client, { run, op, kind, orders }) {
  const { state, mover } = tabs;
  const { names, bare } = KINDS[kind];
  const top = `${TOP}/${batches++}-`;
  const plans = orders.map((at, i) => ({ at, dir: `${top}${i}-` }));
  for (const { dir } of plans) await prepared(tabs, dir, op, bare);
  state.current = -1;
  state.runs = plans.map(({ at, dir }) => {
    const { away, back } = names(mover, dir, MADE.has(op) ? 'new' : 'f');
    return { dir, steps: 0, swaps: new Map(at.map((step, i) => [step, i ? back : away])) };
  });
  const { runs } = state;
  const answers = await run(
    client,
    op,
    plans.map(({ dir }) => dir)
  );
  for (const one of runs) {
    one.over = true;
    await one.pending;
  }
  state.runs = [];
  const results = [];
  for (const [i, { at, dir }] of plans.entries()) {
    const reached = runs[i].failed ? 0 : at.filter((step) => step <= runs[i].steps).length;
    const removed = bare && reached === 2;
    const differs = await changesAt(tabs, { dir, op, removed, answer: answers[i] });
    results.push({ at, reached, steps: runs[i].steps, answer: answers[i], differs });
  }
  return results;
}

const FAR = 20;
export async function crossed({ state }, dir, { from, at }, run, act) {
  const one = { dir, from, steps: 0, swaps: new Map([[at, act]]) };
  state.current = -1;
  state.runs = [one];
  const answer = await run();
  one.over = true;
  await one.pending;
  state.runs = [];
  return { answer, steps: one.steps };
}

export const spaced = (steps, gaps) => {
  const all = [];
  for (let at = 1; at <= steps; at++) {
    if (gaps[0] < FAR) all.push([at]);
    for (const gap of gaps) if (at + gap <= steps + 2) all.push([at, at + gap]);
  }
  return all;
};

const JSPI = typeof WebAssembly.Suspending === 'function';
const TIMEOUT = { timeout: 600_000 };
const AT_ONCE = 40;
const START = [21];

export function rowsOf(names) {
  for (const who of names) {
    const { run, ops, gaps, options, packages } = ROUTES[who];
    test(`${who} works on the file that it opened while another tab renames and removes files`, {
      ...TIMEOUT,
      skip: options?.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending' : false,
    }, async (t) => {
      const tabs = await twoTabs(t, { options, packages });
      const differ = [];
      let ran = 0;
      for (const listed of who === 'a client' ? [true, false] : [true]) {
        const client = await tabs.connect(listed);
        for (const op of listed ? ops : ops.filter((one) => one !== 'start')) {
          const [kind] = Object.keys(KINDS);
          await inOrders(tabs, client, { run, op, kind, orders: [[]] });
          const [alone, next] = await inOrders(tabs, client, { run, op, kind, orders: [[], []] });
          assert.deepEqual([...alone.differs, ...next.differs], [], op);
          const orders = spaced(next.steps, op === 'start' ? START : gaps);
          for (const kind of Object.keys(KINDS).filter((one) => KINDS[one].fits(op)))
            for (let i = 0; i < orders.length; i += AT_ONCE) {
              const some = orders.slice(i, i + AT_ONCE);
              for (const got of await inOrders(tabs, client, { run, op, kind, orders: some })) {
                if (got.reached > 0) ran++;
                if (got.differs.length > 0) differ.push({ op, kind, listed, ...got });
              }
            }
        }
      }
      assert.deepEqual(differ.slice(0, 5), [], `${differ.length} of ${ran} orders`);
      assert.ok(ran > 50, `${ran} orders`);
      t.diagnostic(`${ran} orders`);
    });
  }
}
