import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createKernel } from '../../dist/index.js';
import { postFsNotice } from '../../dist/meta.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { QUOTA_KEY } from '../../src/fs/quota.ts';

const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const LIMIT = 10_000;
const CHUNK = 1000;
const HOME = '/home/cone';

const packaged = new Map();
function packageFiles(name) {
  if (!packaged.has(name)) {
    const url = new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url);
    const base = fileURLToPath(url);
    const read = async () => {
      const files = [];
      for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
        const path = join(e.parentPath, e.name);
        const file = relative(base, path);
        if (e.isFile() && !/^lib\/libpython[^/]*\.a$/.test(file))
          files.push([`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path)]);
      }
      return files;
    };
    packaged.set(name, read());
  }
  return packaged.get(name);
}

const GROWER = `export default async function main(ctx) {
  const [, how, path] = ctx.argv;
  const bytes = new Uint8Array(${CHUNK}).fill(7);
  const said = [];
  const file = how === 'sync' ? ctx.sync.open(path, { write: true, create: true })
    : await ctx.open(path, { write: true, create: true });
  try {
    for (let at = 0; at < 20 * bytes.length; ) at += await file.write(at, bytes);
    said.push('ok');
  } catch (err) { said.push(err.code); }
  try { await file.close(); said.push('closed'); } catch (err) { said.push('close ' + err.code); }
  await ctx.write(1, said.join(' '));
}`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "wasi")
  (data (i32.const 16) "\\00\\04\\00\\00\\e8\\03\\00\\00")
  (func (export "_start") (local $n i32) (local $err i32)
    (if (call $open (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 4)
      (i32.const 1) (i64.const 0x1fffffff) (i64.const 0) (i32.const 0) (i32.const 8))
      (then (call $exit (i32.const 1))))
    (block $end (loop $more
      (local.set $err
        (call $write (i32.load (i32.const 8)) (i32.const 16) (i32.const 1) (i32.const 24)))
      (br_if $end (local.get $err))
      (local.set $n (i32.add (local.get $n) (i32.const 1)))
      (br_if $more (i32.lt_u (local.get $n) (i32.const 20)))))
    (if (call $close (i32.load (i32.const 8))) (then (call $exit (i32.const 2))))
    (call $exit (local.get $err))))`;

const PYTHON = `
import errno, os, sys, threading
path = sys.argv[1]
said = []
def grow():
    fd = os.open(path, os.O_WRONLY | os.O_CREAT)
    try:
        for n in range(20): os.write(fd, b'x' * ${CHUNK})
        said.append('ok')
    except OSError as err: said.append(errno.errorcode[err.errno])
    try:
        os.close(fd)
        said.append('closed')
    except OSError as err: said.append('close ' + errno.errorcode[err.errno])
if sys.argv[2:]:
    t = threading.Thread(target=grow); t.start(); t.join()
else: grow()
print(' '.join(said), end='')
`;

let wat;
async function wasiProgram() {
  wat ??= wabtInit().then((wabt) => {
    const module = wabt.parseWat('grow.wat', WASI);
    return new Uint8Array(module.toBinary({}).buffer);
  });
  return wat;
}

async function command(kernel, name, abi, file, bytes) {
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({
      name,
      slicc: { commands: { [name]: { abi, [abi === 'js' ? 'module' : 'wasm']: file } } },
    })
  );
  await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
}

async function prepared(kernel, packages) {
  for (const name of packages)
    for (const [path, bytes] of await packageFiles(name)) await kernel.writeFile(path, bytes);
  await command(kernel, 'grow', 'js', 'main.mjs', GROWER);
  await command(kernel, 'wgrow', 'wasi', 'grow.wasm', await wasiProgram());
  await kernel.users.add({ name: 'cone' });
}

async function started(t, options = {}, packages = ['wasm-bash', 'wasm-coreutils']) {
  const kernel = await createNodeKernel({ root: memoryRoot(), ...options });
  t.after(() => kernel.terminate());
  await prepared(kernel, packages);
  return kernel;
}

async function limited(kernel, room = LIMIT) {
  await kernel.users.setQuota('cone', 0);
  const { used } = await kernel.users.quota('cone');
  await kernel.users.setQuota('cone', used + room);
  return used;
}

const cone = (kernel, argv) => kernel.run(argv, { user: 'cone', cwd: HOME });
const sh = (kernel, script) => cone(kernel, ['bash', '-c', script]);
const usedBy = async (kernel) => (await kernel.users.quota('cone')).used;
const code = (expected) => (err) => {
  assert.equal(err.code, expected, err.stack);
  return true;
};

async function full(kernel, base, name) {
  assert.equal((await kernel.readFile(`${HOME}/${name}`)).length, LIMIT, name);
  assert.equal(await usedBy(kernel), base + LIMIT, name);
  await assert.rejects(kernel.writeFile(`${HOME}/${name}`, new Uint8Array(LIMIT + 1)), {
    code: 'EDQUOT',
  });
  assert.equal((await kernel.readFile(`${HOME}/${name}`)).length, LIMIT, name);
  assert.equal((await sh(kernel, `rm ${name}`)).status, 0);
  assert.equal(await usedBy(kernel), base, `${name} gives its space back`);
}

const ROUTES = [
  ['a program in its Emscripten glue', {}],
  ["an Emscripten program with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
];

for (const [name, options] of ROUTES)
  for (const ranged of [true, false])
    test(`${name} gets EDQUOT from the write that would pass the ceiling (ranged: ${ranged})`, {
      ...TIMEOUT,
      skip: options.blocking === 'async' && !JSPI,
    }, async (t) => {
      const kernel = await started(t, { ...options, ranged });
      const base = await limited(kernel);
      const own = await cone(kernel, ['dd', 'if=/dev/zero', 'of=own', 'bs=1000', 'count=20']);
      assert.match(own.stderr, /error writing 'own': (Disk q|Q)uota exceeded/);
      assert.match(own.stderr, /10\+0 records out/);
      await full(kernel, base, 'own');
      const shared = await sh(kernel, 'dd if=/dev/zero bs=1000 count=20 > shared');
      assert.match(shared.stderr, /uota exceeded/);
      assert.match(shared.stderr, /10\+0 records out/);
      await full(kernel, base, 'shared');
      const appended = await sh(kernel, 'dd if=/dev/zero bs=1000 count=20 >> appended');
      assert.match(appended.stderr, /10\+0 records out/);
      await full(kernel, base, 'appended');
      const cut = await sh(kernel, 'truncate -s 10000 cut; truncate -s 10001 cut');
      assert.match(cut.stderr, /uota exceeded/);
      await full(kernel, base, 'cut');
    });

for (const [name, options] of [
  ['the worker host', {}],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
])
  test(`WASI, WASIX and pthread programs get EDQUOT from the write that would pass the ceiling, on ${name}, and so do JS programs where they run`, {
    ...TIMEOUT,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const kernel = await started(t, options, ['wasm-bash', 'wasm-coreutils', 'wasix-python']);
    for (const more of [[], ['thread']])
      assert.equal((await cone(kernel, ['python3', '-c', PYTHON, 'warm', ...more])).status, 0);
    const base = await limited(kernel);
    const wasi = await cone(kernel, ['wgrow']);
    assert.deepEqual([wasi.status, wasi.stderr], [19, '']);
    await full(kernel, base, 'wasi');
    for (const [file, ...more] of [['py'], ['thread', 'thread']]) {
      const python = await cone(kernel, ['python3', '-c', PYTHON, file, ...more]);
      assert.equal(python.stdout, 'EDQUOT closed', python.stderr);
      await full(kernel, base, file);
    }
    for (const how of options.blocking === 'async' ? [] : ['plain', 'sync']) {
      const js = await cone(kernel, ['grow', how, `${HOME}/${how}`]);
      assert.equal(js.stdout, 'EDQUOT closed', js.stderr);
      await full(kernel, base, how);
    }
  });

test(
  'the ceiling counts what the user has stored, wherever it is, and nobody else',
  TIMEOUT,
  async (t) => {
    const kernel = await started(t);
    await kernel.users.add({ name: 'other' });
    assert.equal(await kernel.users.quota('cone'), undefined);
    await sh(
      kernel,
      'mkdir -p a/b; head -c 3000 /dev/zero > a/b/f; head -c 500 /dev/zero > /tmp/t'
    );
    const root = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
    await root(`head -c 7000 /dev/zero > ${HOME}/roots`);
    const base = await limited(kernel, 0);
    const settings = (await kernel.readFile(`${HOME}/.config/pnpm/config.yaml`)).length;
    assert.equal(base, 3500 + settings);

    await kernel.users.setQuota('cone', base + LIMIT);
    await kernel.run(['bash', '-c', 'head -c 50000 /dev/zero > ~/f'], {
      user: 'other',
      cwd: '/home/other',
      login: true,
    });
    assert.equal(await usedBy(kernel), base);

    assert.equal((await root(`chown cone ${HOME}/roots`)).status, 0);
    assert.equal(await usedBy(kernel), base + 7000);
    await root(`head -c 3001 /dev/zero > ${HOME}/more`);
    const refused = await root(`chown cone ${HOME}/more`);
    assert.match(refused.stderr, /uota exceeded/);
    assert.equal((await root(`stat -c %U ${HOME}/more`)).stdout, 'root\n');
    assert.equal((await root(`chown root ${HOME}/roots; mv ${HOME}/a /var-a`)).status, 0);
    assert.equal(await usedBy(kernel), base);
    assert.equal((await root('rm -r /var-a')).status, 0);
    assert.equal(await usedBy(kernel), base - 3000);

    const saved =
      'for i in 1 2 3 4 5 6; do head -c 4000 /dev/zero > new && mv new doc || exit 1; done';
    assert.equal((await sh(kernel, saved)).status, 0);
    assert.equal(await usedBy(kernel), base - 3000 + 4000);
    assert.equal(
      (await sh(kernel, ': > doc; head -c 2000 /dev/zero > doc; cp doc copy')).status,
      0
    );
    assert.equal(await usedBy(kernel), base - 3000 + 4000);
  }
);

test(
  'a write over the ceiling changes nothing, and one that adds nothing still works',
  TIMEOUT,
  async (t) => {
    const kernel = await started(t);
    const base = await limited(kernel);
    await sh(kernel, "printf 'abcdefghij' > f; truncate -s 9000 f");
    const before = await kernel.readFile(`${HOME}/f`);
    for (const script of [
      'head -c 1001 /dev/zero | dd of=f bs=2000 seek=9000 oflag=seek_bytes conv=notrunc',
    ])
      assert.match((await sh(kernel, script)).stderr, /uota exceeded/);
    assert.deepEqual(await kernel.readFile(`${HOME}/f`), before);
    assert.equal(await usedBy(kernel), base + 9000);
    await kernel.users.setQuota('cone', 5);
    assert.equal((await sh(kernel, "printf 'ABC' | dd of=f conv=notrunc")).status, 0);
    assert.equal((await sh(kernel, 'printf x > g')).status, 1);
    assert.equal((await sh(kernel, 'truncate -s 3 f; cat f')).stdout, 'ABC');
    await kernel.users.setQuota('cone', null);
    assert.equal(await kernel.users.quota('cone'), undefined);
    assert.equal((await sh(kernel, 'head -c 50000 /dev/zero > g')).status, 0);
  }
);

test('a mounted file system does not count', TIMEOUT, async (t) => {
  const kernel = await started(t);
  const base = await limited(kernel);
  await kernel.run(['mkdir', '/mnt'], { cwd: '/' });
  await kernel.mount({ type: 'tmpfs', source: 'none', target: '/mnt' });
  await kernel.chmod('/mnt', 0o1777);
  const wrote = await sh(kernel, 'head -c 50000 /dev/zero > /mnt/f && stat -c %s /mnt/f');
  assert.equal(wrote.stdout, '50000\n', wrote.stderr);
  assert.equal(await usedBy(kernel), base);
});

test('a full disk is still ENOSPC, and gives the reserved bytes back', TIMEOUT, async (t) => {
  let left = Infinity;
  const disk = (dir) =>
    new Proxy(dir, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (key === 'getDirectoryHandle')
          return async (...args) => disk(await value.apply(target, args));
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const root = memoryRoot();
  const kernel = await started(t, { root: disk(root) });
  const base = await limited(kernel);
  await sh(kernel, ': > f');
  const home = await (await root.getDirectoryHandle('home')).getDirectoryHandle('cone');
  const proto = Object.getPrototypeOf(await home.getFileHandle('f'));
  const { createWritable } = proto;
  t.after(() => {
    proto.createWritable = createWritable;
  });
  proto.createWritable = async function (...args) {
    if (left === 0) throw new DOMException('full', 'QuotaExceededError');
    return createWritable.apply(this, args);
  };
  left = 0;
  const r = await sh(kernel, 'head -c 5000 /dev/zero > f');
  left = Infinity;
  assert.match(r.stderr, /No space left on device/);
  assert.equal(await usedBy(kernel), base);
});

test('only the page sets a ceiling, for a user account and in whole bytes', TIMEOUT, async (t) => {
  const kernel = await started(t);
  assert.equal(kernel.supports('user-quota'), true);
  for (const bytes of [undefined, -1, 1.5, '5', Infinity, Number.NaN])
    await assert.rejects(kernel.users.setQuota('cone', bytes), code('EINVAL'), String(bytes));
  await assert.rejects(kernel.users.setQuota('nobody', 5), code('EPERM'));
  await assert.rejects(kernel.users.setQuota('root', 5), code('EPERM'));
  await assert.rejects(kernel.users.setQuota('who', 5), code('ENOENT'));
  await limited(kernel);
  const find = await kernel.run(['bash', '-c', 'ls -a /; ls /quota:* "/quota:"'], { cwd: '/' });
  assert.doesNotMatch(find.stdout, /quota/);
  assert.equal(await kernel.users.remove('cone', { keepHome: true }), true);
  await assert.rejects(kernel.users.quota('cone'), code('ENOENT'));

  const off = await createNodeKernel({ root: memoryRoot(), users: 'off' });
  t.after(() => off.terminate());
  await off.users.add({ name: 'cone' });
  assert.equal(off.supports('user-quota'), false);
  await assert.rejects(off.users.setQuota('cone', 5), code('ENOTSUP'));
});

test('a page whose worker is older refuses to set a ceiling', async (t) => {
  const sent = [];
  class OldWorker extends EventTarget {
    postMessage(message) {
      sent.push(message.op);
      const data = { id: message.id, result: true, capabilities: ['users-remove'] };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
    }
    terminate() {}
  }
  const before = [globalThis.Worker, globalThis.crossOriginIsolated];
  Object.assign(globalThis, { Worker: OldWorker, crossOriginIsolated: true });
  t.after(() => {
    [globalThis.Worker, globalThis.crossOriginIsolated] = before;
  });
  const kernel = await createKernel({ workerUrl: 'https://example.com/kernel-worker.js' });
  assert.equal(kernel.supports('user-quota'), false);
  await assert.rejects(kernel.users.setQuota('cone', 5), code('ENOSYS'));
  await assert.rejects(kernel.users.quota('cone'), code('ENOSYS'));
  assert.deepEqual(
    sent.filter((op) => op.startsWith('users-')),
    []
  );
});

let roots = 0;
async function tabs(t, { meta = new MemoryMeta(), root = memoryRoot() } = {}) {
  const channel = `slicc-kernel-dirs:quota-${process.pid}-${roots++}`;
  const open = async (options = {}) => {
    setTestRootChannel(channel);
    try {
      const kernel = await createNodeKernel({ root, meta, ...options });
      t.after(() => kernel.terminate());
      return kernel;
    } finally {
      setTestRootChannel(undefined);
    }
  };
  const first = await open();
  await prepared(first, ['wasm-bash', 'wasm-coreutils']);
  return { first, open, meta, root, channel };
}

test('writes of a user without a ceiling take no lock and write no count', TIMEOUT, async (t) => {
  const meta = new MemoryMeta();
  let counts = 0;
  const update = meta.update.bind(meta);
  meta.update = (path, change) => {
    if (path === QUOTA_KEY) counts++;
    return update(path, change);
  };
  const { first } = await tabs(t, { meta });
  await first.users.add({ name: 'other' });
  await limited(first);
  const { request } = navigator.locks;
  const asked = [];
  t.after(() => {
    navigator.locks.request = request;
  });
  navigator.locks.request = function (name, ...rest) {
    if (String(name).startsWith('slicc-quota')) asked.push(name);
    return request.call(this, name, ...rest);
  };
  counts = 0;
  const script = 'head -c 9000 /dev/zero > f; echo x >> f; truncate -s 5 f; cp f g; mv g h; rm h';
  const r = await first.run(['bash', '-c', script], { user: 'other', cwd: '/home/other' });
  assert.deepEqual([r.status, asked, counts], [0, [], 0], r.stderr);
  await sh(first, 'echo x > f');
  assert.ok(asked.length > 0 && counts > 0);
});

test('two tabs never both pass the ceiling', TIMEOUT, async (t) => {
  const { first, open } = await tabs(t);
  const second = await open();
  const base = await limited(first);
  assert.deepEqual(await second.users.quota('cone'), { limit: base + LIMIT, used: base });
  const script = (tag) =>
    `for i in $(seq 12); do head -c 900 /dev/zero > ${tag}$i 2>/dev/null || rm ${tag}$i; done`;
  const [a, b] = await Promise.all([sh(first, script('a')), sh(second, script('b'))]);
  assert.deepEqual([a.status, b.status], [0, 0], a.stderr + b.stderr);
  assert.equal((await sh(first, 'ls -d a* b* | wc -l')).stdout, '11\n');
  assert.equal(await usedBy(second), base + 11 * 900);
  await sh(second, 'rm a* b*');
  assert.equal(await usedBy(first), base);
  await second.users.setQuota('cone', base + 5);
  assert.equal((await sh(first, 'echo 123456 > c')).status, 1);
  assert.equal((await sh(first, 'echo 1234 > c')).status, 0);
});

test('a ceiling set while another tab writes counts those writes', TIMEOUT, async (t) => {
  const { first, open } = await tabs(t);
  const second = await open();
  const writing = sh(second, 'for i in $(seq 40); do head -c 500 /dev/zero >> log || exit 9; done');
  while (!(await first.readFile(`${HOME}/log`).catch(() => ''))?.length) await sleep(1);
  await first.users.setQuota('cone', LIMIT);
  const wrote = await writing;
  assert.equal(wrote.status, 9);
  const log = (await first.readFile(`${HOME}/log`)).length;
  const settings = (await first.readFile(`${HOME}/.config/pnpm/config.yaml`)).length;
  assert.equal(await usedBy(first), log + settings);
  assert.ok(log + settings <= LIMIT && log + settings > LIMIT - 500, String(log));
});

test(
  'a tab with a kernel that keeps no ceilings makes setting one fail, and what it wrote counts later',
  TIMEOUT,
  async (t) => {
    const { first, meta, root, channel } = await tabs(t);
    const older = new OpfsFs(root, meta, channel, { ranged: true });
    await older.exists('/');
    await assert.rejects(first.users.setQuota('cone', LIMIT), code('EBUSY'));
    assert.equal(await first.users.quota('cone'), undefined);
    assert.equal((await sh(first, 'head -c 20000 /dev/zero > f')).status, 0);
  }
);

test(
  'what a later tab without ceilings writes for the user counts against the next write',
  TIMEOUT,
  async (t) => {
    const { first, meta, root, channel } = await tabs(t);
    const base = await limited(first);
    const older = new OpfsFs(root, meta, channel, { ranged: true });
    await older.writeFile(`${HOME}/late`, new Uint8Array(LIMIT - 5));
    assert.equal((await sh(first, 'echo 12345 > more')).status, 1);
    assert.equal((await sh(first, 'echo 1234 > more')).status, 0);
    assert.deepEqual(await first.users.quota('cone'), { limit: base + LIMIT, used: base + LIMIT });
  }
);

test(
  'a ceiling outlives the kernel, and files written without it count at the next boot',
  TIMEOUT,
  async (t) => {
    const meta = new MemoryMeta();
    const root = memoryRoot();
    const kernel = await started(t, { root, meta });
    const base = await limited(kernel);
    kernel.terminate();
    const older = new OpfsFs(root, meta);
    await older.reconcile();
    await older.writeFile(`${HOME}/late`, new Uint8Array(LIMIT - 5));
    const next = await createNodeKernel({ root, meta });
    t.after(() => next.terminate());
    assert.equal((await sh(next, 'echo 12345 > more')).status, 1);
    assert.equal((await sh(next, 'echo 1234 > more')).status, 0);
    assert.deepEqual(await next.users.quota('cone'), { limit: base + LIMIT, used: base + LIMIT });
  }
);

async function leaver(t, channel, lock, shared) {
  const gone = Promise.withResolvers();
  const locks = {
    query: () => navigator.locks.query(),
    request: (name, ...args) => {
      const run = args.pop();
      return navigator.locks.request(name, ...args, (held) =>
        Promise.race([run(held), gone.promise])
      );
    },
  };
  const meta = new Proxy(new MemoryMeta(), {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args) => value.apply([args[0]].flat()[0] === QUOTA_KEY ? shared : target, args);
    },
  });
  const fs = new OpfsFs(memoryRoot(), meta, channel, { locks });
  fs.trackOwners();
  await fs.peers().joined();
  await new Promise((held) => {
    void locks.request(lock, () => {
      held();
      return gone.promise;
    });
  });
  const leave = () => {
    for (const { channel: open } of [fs, fs.remote, fs.quota]) open.close();
    gone.resolve();
  };
  t.after(leave);
  return { leave, announce: (from, to) => void fs.remote.renamingTree({ from, to, lock }) };
}

async function halfMoved(t, meta, { half = [], second = meta, announced = false, more = {} } = {}) {
  const { first, open, channel, root: files } = await tabs(t, { meta });
  const kernels = [first, await open({ meta: second })];
  const root = (script) => first.run(['bash', '-c', script], { cwd: '/' });
  const names = ['out1', 'out2'];
  for (const name of names) {
    await sh(first, `mkdir ${name}`);
    await root(`mkdir -p /srv/${name}; head -c 3000 /dev/zero > /srv/${name}/x`);
  }
  const home = await (await files.getDirectoryHandle('home')).getDirectoryHandle('cone');
  for (const name of names) await home.removeEntry(name);
  const { uid, gid } = (await first.users.list()).find(({ name }) => name === 'cone');
  const low = await limited(first, 4000);
  const lock = `slicc-rename:${channel}:${crypto.randomUUID()}`;
  const { leave, announce } = await leaver(t, channel, lock, meta);
  for (const [i, name] of names.entries()) {
    const path = `/.slicc-renames/${name}`;
    const move = { from: `${HOME}/${name}`, to: `/srv/${name}`, at: i + 1, lock };
    half.push(path);
    await meta.update(path, () => ({
      path,
      rename: { ...move, ...more, root: { ino: 71 + i, uid, gid } },
    }));
    if (announced) announce(move.from, move.to);
  }
  await sleep(500);
  const left = async () => (await meta.get(half)).filter(Boolean).length;
  assert.equal(await left(), 2, 'both renames wait for their tab');
  const owned = async () => {
    const { stdout } = await root('stat -c %U:%s /srv/out1 /srv/out1/* /srv/out2 /srv/out2/*');
    return stdout.match(/cone/g)?.length;
  };
  const recount = async () => {
    const metadata = channel.slice('slicc-kernel-dirs:'.length);
    postFsNotice({ paths: [`${HOME}/noticed`] }, { metadata });
    await sleep(200);
  };
  return { kernels, leave, left, low, owned, recount };
}

const raises = (was, now) =>
  Object.entries(now?.quota?.users ?? {}).some(
    ([uid, { under }]) => under > (was?.quota?.users[uid]?.under ?? 0)
  );

for (const [who, survivor] of [
  ['the tab that finished them', 0],
  ['another tab', 1],
])
  for (const ask of ['write', 'quota()'])
    test(
      `renames a tab left half done are all finished when the store refuses to mark the count, and the next ${ask} in ${who} counts again`,
      TIMEOUT,
      async (t) => {
        const meta = new MemoryMeta();
        const half = [];
        const finished = Promise.withResolvers();
        const late = new Proxy(meta, {
          get(target, key) {
            const value = Reflect.get(target, key);
            if (typeof value !== 'function') return value;
            return async (...args) => {
              if (key === 'under' && half.length > 0) await finished.promise;
              return value.apply(target, args);
            };
          },
        });
        const { kernels, leave, left, low, owned } = await halfMoved(t, meta, {
          half,
          second: late,
        });
        let refused = 0;
        const update = meta.update.bind(meta);
        meta.update = async (path, change) => {
          const [was] = await meta.get([path]);
          if (path === QUOTA_KEY && raises(was, change(was))) {
            refused++;
            throw new Error('the store is unavailable');
          }
          return update(path, change);
        };
        leave();
        for (let i = 0; i < 200 && (refused < 2 || (await left()) > 0); i++) await sleep(25);
        assert.equal(await left(), 0, 'every rename is finished');
        assert.equal(refused, 2);
        finished.resolve();
        await sleep(200);
        const kernel = kernels[survivor];
        if (ask === 'write') assert.equal((await sh(kernel, 'echo x > more')).status, 1);
        meta.update = update;
        if (ask === 'write') assert.equal((await sh(kernel, 'echo x > more')).status, 1);
        assert.deepEqual(await kernel.users.quota('cone'), { limit: low + 4000, used: low + 6000 });
        assert.equal(await owned(), 4);
      }
    );

for (const ask of ['write', 'quota()'])
  test(
    `renames that a tab had announced and left half done count for the next ${ask} once another tab has finished them`,
    TIMEOUT,
    async (t) => {
      const meta = new MemoryMeta();
      const { kernels, leave, left, low, owned } = await halfMoved(t, meta, { announced: true });
      leave();
      for (let i = 0; i < 200 && (await left()) > 0; i++) await sleep(25);
      assert.equal(await left(), 0, 'every rename is finished');
      await sleep(200);
      for (const kernel of kernels) {
        if (ask === 'write') assert.equal((await sh(kernel, 'echo x > more')).status, 1);
        assert.deepEqual(await kernel.users.quota('cone'), { limit: low + 4000, used: low + 6000 });
      }
      assert.equal(await owned(), 4);
    }
  );

const GAP = 'head -c 4000 /dev/zero > gap; echo $?; stat -c %s gap';
const ASKS = {
  write: async (kernel) => (await sh(kernel, GAP)).stdout,
  'quota()': (kernel) => kernel.users.quota('cone'),
  'setQuota()': (kernel, limit) => kernel.users.setQuota('cone', limit),
};

for (const [ask, run] of Object.entries(ASKS))
  test(
    `a ${ask} that needs a count waits until a move of the user's files that a tab left half done is finished`,
    TIMEOUT,
    async (t) => {
      const { kernels, leave, left, low, recount } = await halfMoved(t, new MemoryMeta());
      const limit = low + 4000;
      await recount();
      let answered = false;
      const asked = run(kernels[1], limit).then((answer) => {
        answered = true;
        return answer;
      });
      await sleep(1000);
      assert.deepEqual([answered, await left()], [false, 2]);
      leave();
      const answer = await asked;
      assert.equal(await left(), 0);
      if (ask === 'write') assert.equal(answer, '1\n0\n');
      for (const kernel of kernels)
        assert.deepEqual(await kernel.users.quota('cone'), { limit, used: low + 6000 });
    }
  );

test(
  'a count that waits too long for such a move is EBUSY and changes nothing, and other users are counted meanwhile',
  TIMEOUT,
  async (t) => {
    const { kernels, left, recount } = await halfMoved(t, new MemoryMeta());
    const [first, second] = kernels;
    await first.users.add({ name: 'other' });
    await recount();
    const late = Promise.all([
      sh(second, 'head -c 10 /dev/zero > gap'),
      assert.rejects(first.users.quota('cone'), code('EBUSY')),
      assert.rejects(second.users.setQuota('cone', 1), code('EBUSY')),
    ]);
    const settled = late.then(() => 'late');
    const others = first.users.setQuota('other', 500).then(() => first.users.quota('other'));
    assert.equal((await Promise.race([others, settled])).limit, 500);
    const [write] = await late;
    assert.equal(write.status, 1);
    assert.match(write.stderr, /busy/);
    assert.equal((await sh(second, 'stat -c %s gap')).stdout, '0\n');
    assert.equal(await left(), 2);
    assert.equal((await sh(second, 'rm gap')).status, 0);
  }
);

test('a count does not wait for a move that has moved nothing yet', TIMEOUT, async (t) => {
  const { kernels, left, low, recount } = await halfMoved(t, new MemoryMeta(), {
    more: { unmoved: true },
  });
  await recount();
  const began = performance.now();
  assert.deepEqual(await kernels[1].users.quota('cone'), { limit: low + 4000, used: low });
  assert.ok(performance.now() - began < 5000);
  assert.equal(await left(), 2);
});
