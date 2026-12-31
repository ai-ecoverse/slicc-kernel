import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import wabtInit from 'wabt';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { PathMap } from '../../src/fs/path-map.ts';
import { install } from './cut-guests.mjs';
import { createKernelOn, webkitDisk } from './webkit-opfs.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const NATIVE = [
  'copyFileExclusive',
  'createExclusiveChild',
  'directoryIdAt',
  'discardEmptyClaim',
  'getUniqueId',
  'prepareExclusiveDirectory',
];
const NO_SPACE = /No space left on device|ENOSPC/;
const WASI_ENOSPC = 51;
const OK = { status: 0, stdout: '', stderr: '' };

const HOSTS = [
  ['programs in their Emscripten glue', {}],
  ["Emscripten programs with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
];
const timed = (options = {}) => ({
  timeout: 300_000,
  skip: options.blocking === 'async' && !JSPI && 'this Node has no JSPI',
});

const JS = `export default async function main(ctx) {
  const [, how, name, text] = ctx.argv;
  const { fs } = how === 'sync' ? ctx.sync : ctx;
  try {
    if (how === 'chmod') await fs.chmod(name, 0o600);
    else if (how === 'hold') {
      const file = await ctx.open(name, { write: true });
      await ctx.fs.writeFile('/tmp/opened', '');
      while (!(await ctx.fs.exists('/tmp/go'))) await new Promise((go) => setTimeout(go, 5));
      await file.write(0, new TextEncoder().encode(text));
      await file.close();
    } else await fs.writeFile(name, 'mine', { mode: 0o600 });
  } catch (err) {
    await ctx.write(2, err.code);
    return 1;
  }
}`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "newmine")
  (data (i32.const 16) "\\03\\00\\00\\00\\04\\00\\00\\00")
  (func (export "_start") (local $err i32)
    (local.set $err (call $open (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 3)
      (i32.const 1) (i64.const 0x1fffffff) (i64.const 0) (i32.const 0) (i32.const 8)))
    (if (local.get $err) (then (call $exit (local.get $err))))
    (call $exit (call $write (i32.load (i32.const 8)) (i32.const 16) (i32.const 1) (i32.const 24)))))`;

const PYTHON = `
import os, sys, threading, time
def wait():
    while not os.path.exists('/tmp/go'): time.sleep(0.01)
def said(what):
    print(what, end=' ', flush=True)
def tried(what, op):
    try:
        got = op()
        said(what)
        return got
    except OSError as err: said(what + ' ' + os.strerror(err.errno).replace(' ', '-'))
def made():
    fd = tried('open', lambda: os.open('new', os.O_WRONLY | os.O_CREAT, 0o600))
    tried('write', lambda: os.write(fd, b'mine'))
    if 'waits' in sys.argv:
        wait()
        tried('write', lambda: os.write(fd, b'mine'))
    tried('close', lambda: os.close(fd))
if 'thread' in sys.argv:
    t = threading.Thread(target=made); t.start(); t.join()
else: made()
`;
const FOLDER = `
import os
os.mkdir('new', 0o700)
open('new/file', 'w').write('mine')
`;
const SOCKET = `
import os, socket
os.umask(0o077)
socket.socket(socket.AF_UNIX).bind('new')
`;
const MODES = {
  python: ['python3', '-c', "import os; os.chmod('old', 0o600)"],
  'python by descriptor': [
    'python3',
    '-c',
    "import os; os.fchmod(os.open('old', os.O_RDONLY), 0o600)",
  ],
  chmod: ['chmod', '600', 'old'],
  js: ['jsmk', 'chmod', 'old'],
};

const PROGRAMS = {
  cp: ['cp key new', 'file'],
  'cp -p': ['cp -p key new', 'file'],
  'a redirect': ['umask 077; echo mine > new', 'file'],
  'a redirect with noclobber': ['umask 077; set -C; echo mine > new', 'file'],
  install: ['install -m 600 key new', 'file'],
  touch: ['umask 077; touch new', 'empty'],
  mkdir: ['mkdir -m 700 new', 'folder'],
  mkfifo: ['mkfifo -m 600 new', 'fifo'],
  'a WASI program': ['umask 077; wasimk', 'file'],
  'a WASIX program': [`umask 077; python3 -c "open('new', 'w').write('mine')"`, 'file'],
  'a socket': [`python3 -c "$SOCKET"`, 'socket'],
  'a JS program': ['jsmk async new', 'file'],
  'a JS program, sync': ['jsmk sync new', 'file'],
};
const KINDS = {
  file: '-rw------- alice',
  empty: '-rw------- alice',
  folder: 'drwx------ alice',
  fifo: 'prw------- alice',
  socket: 'srwx------ alice',
};

class TightMeta extends MemoryMeta {
  full = false;
  meanwhile = async () => {};

  async update(path, change) {
    if (this.full && path.startsWith('/srv/')) {
      await this.meanwhile(path);
      throw new DOMException('no room for metadata', 'QuotaExceededError');
    }
    return super.update(path, change);
  }
}

function plainRoot(t) {
  const root = memoryRoot();
  const proto = Object.getPrototypeOf(root);
  const kept = NATIVE.map((name) => [name, Object.getOwnPropertyDescriptor(proto, name)]);
  for (const name of NATIVE) proto[name] = undefined;
  t.after(() => {
    for (const [name, own] of kept)
      if (own) Object.defineProperty(proto, name, own);
      else delete proto[name];
  });
  return root;
}

const ROOTS = {
  'a root as Chrome has it': (t, options) => {
    const root = plainRoot(t);
    return [root, createNodeKernel({ root, ranged: true, ...options })];
  },
  'a root as WebKit has it': (_, options) => {
    const disk = webkitDisk();
    const tab = disk.tab();
    return [tab.root, createKernelOn(disk, options, tab)];
  },
  'a root of Node': (_, options) => {
    const root = memoryRoot();
    return [root, createNodeKernel({ root, ...options })];
  },
};

async function command(kernel, name, abi, file, bytes) {
  const commands = { [name]: { abi, [abi === 'js' ? 'module' : 'wasm']: file } };
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands } })
  );
  await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
}

let wasm;
async function prepared(
  t,
  boot,
  options = {},
  packages = ['wasix-python'],
  meta = new TightMeta()
) {
  t.mock.method(console, 'warn', () => {});
  const [root, booting] = boot(t, { meta, users: 'enforce', ...options });
  const kernel = await booting;
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  await command(kernel, 'jsmk', 'js', 'main.mjs', JS);
  wasm ??= wabtInit().then(
    (wabt) => new Uint8Array(wabt.parseWat('make.wat', WASI).toBinary({}).buffer)
  );
  await command(kernel, 'wasimk', 'wasi', 'make.wasm', await wasm);
  for (const name of ['alice', 'bob']) await kernel.users.add({ name });
  const as = (user, script, cwd = '/srv', on = kernel) =>
    on.run(['bash', '-c', script], { user, cwd, env: { SOCKET } });
  assert.deepEqual(await as('root', 'mkdir -m 777 /srv && mkdir -m 1777 /srv/shared', '/'), OK);
  const key = 'mkdir -m 777 own; umask 077; echo mine > shared/key; echo mine > own/key';
  assert.deepEqual(await as('alice', key), OK);
  assert.equal((await as('alice', 'python3 -c 1 || true')).status, 0);
  const until = async (done) => {
    for (let i = 0; !(await done()); i++) {
      assert.ok(i < 200, `still not: ${done}`);
      await sleep(10);
    }
  };
  const stored = async (path) => {
    const names = path.split('/').filter(Boolean);
    const name = names.pop();
    let dir = root;
    for (const at of names) dir = await dir.getDirectoryHandle(at);
    return (await (await dir.getFileHandle(name)).getFile()).size;
  };
  return { kernel, meta, as, until, stored };
}

const KILL =
  'for p in /proc/[0-9]*; do [[ $(tr "\\0" " " < $p/cmdline) != python3* ]] || kill -9 ${p#/proc/}; done';
const LOOK = "stat -c '%A %U' new";
const names = async (as, cwd) => (await as('root', 'ls -A', cwd)).stdout;

for (const [root, boot] of Object.entries(ROOTS).slice(0, 2))
  for (const [host, options] of HOSTS)
    test(
      `what ${host} make while there is no room for its record is not there afterwards, and the next try makes it with its mode, on ${root}`,
      timed(options),
      async (t) => {
        const { meta, as } = await prepared(t, boot, options);
        for (const [program, [script, kind]] of Object.entries(PROGRAMS)) {
          if (options.blocking === 'async' && program.startsWith('a JS')) continue;
          for (const cwd of ['/srv/shared', '/srv/own']) {
            const where = `${program} in ${cwd}`;
            meta.full = true;
            const refused = await as('alice', script, cwd);
            if (program === 'a WASI program') assert.equal(refused.status, WASI_ENOSPC, where);
            else assert.match(refused.stderr, NO_SPACE, where);
            assert.notEqual(refused.status, 0, where);
            assert.equal(await names(as, cwd), 'key\n', where);

            meta.full = false;
            const made = await as('alice', script, cwd);
            assert.deepEqual([made.status, made.stderr], [0, ''], where);
            assert.equal((await as('bob', LOOK, cwd)).stdout, `${KINDS[kind]}\n`, where);
            if (kind === 'file')
              assert.match((await as('alice', 'cat new', cwd)).stdout, /^mine\n?$/, where);
            assert.deepEqual(await as('alice', 'rm -r new', cwd), OK, where);
          }
        }
      }
    );

const python = (kernel, how, cwd = '/srv/own') =>
  kernel.run(['python3', '-c', PYTHON, ...how], { user: 'alice', cwd });

const REFUSALS = {
  'at once': {
    refused: 'open write No-space-left-on-device close ',
    later: ['open write No-space-left-on-device write close ', 'mine'],
  },
  'when it is closed': {
    refused: 'open write close No-space-left-on-device ',
    later: ['open write write close ', 'minemine'],
  },
};

for (const [root, boot] of Object.entries(ROOTS))
  for (const [host, options] of [HOSTS[0], HOSTS[2]])
    test(
      `a file whose mode a WASIX program can't store takes no byte before it is stored, is closed to others until then, and is gone once the program ends without it: ${host}, ${root}`,
      timed(options),
      async (t) => {
        const { kernel, meta, as, until, stored } = await prepared(t, boot, options);
        const { refused, later } =
          REFUSALS[root.includes('WebKit') ? 'at once' : 'when it is closed'];
        for (const how of [[], ['thread']]) {
          meta.full = true;
          const { stdout: said, stderr } = await python(kernel, how);
          assert.equal(said, refused, stderr);
          await until(async () => (await names(as, '/srv/own')) === 'key\n');

          const running = python(kernel, [...how, 'waits']);
          await until(async () => (await names(as, '/srv/own')) === 'key\nnew\n');
          await until(
            async () => (await as('bob', LOOK, '/srv/own')).stdout === '-rw------- alice\n'
          );
          await sleep(100);
          const seen = await as('bob', 'cat new', '/srv/own');
          assert.deepEqual([seen.stdout, seen.status], ['', 1]);
          assert.equal(await stored('/srv/own/new'), 0);
          meta.full = false;
          assert.deepEqual(await as('root', 'touch /tmp/go'), OK);
          assert.equal((await running).stdout, later[0]);
          assert.equal((await as('bob', LOOK, '/srv/own')).stdout, '-rw------- alice\n');
          assert.equal((await as('alice', 'cat new; rm new', '/srv/own')).stdout, later[1]);
          assert.deepEqual(await as('root', 'rm /tmp/go'), OK);

          meta.full = true;
          const folder = await as('alice', `python3 -c "${FOLDER}"`, '/srv/own');
          assert.notEqual(folder.status, 0);
          assert.equal(await names(as, '/srv/own'), 'key\n');
        }

        const killed = python(kernel, ['waits']);
        await until(async () => (await names(as, '/srv/own')) === 'key\nnew\n');
        await sleep(100);
        assert.deepEqual(await as('root', KILL), OK);
        await killed;
        await until(async () => (await names(as, '/srv/own')) === 'key\n');
      }
    );

for (const [host, options] of HOSTS)
  test(
    `a changed mode that there is no room for is an error for every program, and the file keeps the old one: ${host}`,
    timed(options),
    async (t) => {
      const { kernel, meta, as } = await prepared(t, ROOTS['a root as Chrome has it'], options);
      assert.deepEqual(await as('alice', 'echo all > old', '/srv/own'), OK);
      meta.full = true;
      for (const [program, argv] of Object.entries(MODES)) {
        if (options.blocking === 'async' && program === 'js') continue;
        const tried = await kernel.run(argv, { user: 'alice', cwd: '/srv/own' });
        assert.notEqual(tried.status, 0, program);
        assert.match(tried.stderr, NO_SPACE, program);
        const mode = await as('bob', 'stat -c %a old', '/srv/own');
        assert.equal(mode.stdout, '644\n', program);
      }
      meta.full = false;
      for (const [program, argv] of Object.entries(MODES)) {
        if (options.blocking === 'async' && program === 'js') continue;
        assert.deepEqual(await as('alice', 'chmod 644 old', '/srv/own'), OK);
        assert.deepEqual(await kernel.run(argv, { user: 'alice', cwd: '/srv/own' }), OK, program);
        assert.equal((await as('bob', 'stat -c %a old', '/srv/own')).stdout, '600\n', program);
      }
    }
  );

test(
  'a new file that can neither be recorded nor removed is closed to others, and takes no byte before it is recorded',
  timed(),
  async (t) => {
    const { meta, as } = await prepared(t, ROOTS['a root as Chrome has it'], {}, []);
    const proto = Object.getPrototypeOf(memoryRoot());
    const { removeEntry } = proto;
    proto.removeEntry = async function (name, ...rest) {
      if (name === 'new' && meta.full)
        throw new DOMException('in use', 'NoModificationAllowedError');
      return removeEntry.call(this, name, ...rest);
    };
    t.after(() => {
      proto.removeEntry = removeEntry;
    });
    for (const cwd of ['/srv/shared', '/srv/own']) {
      meta.full = true;
      for (let i = 0; i < 2; i++) {
        assert.match((await as('alice', 'cp key new', cwd)).stderr, NO_SPACE);
        assert.equal((await as('bob', LOOK, cwd)).stdout, '-rw------- alice\n');
        assert.equal((await as('root', 'stat -c %s new', cwd)).stdout, '0\n');
      }
      meta.full = false;
      assert.deepEqual(await as('alice', 'cp key new', cwd), OK);
      const [row] = await meta.get([`${cwd}/new`]);
      assert.deepEqual(
        [row.uid ?? 'as the folder', row.mode],
        [cwd.endsWith('own') ? 'as the folder' : 1000, 0o600]
      );
      assert.equal((await as('alice', 'cat new', cwd)).stdout, 'mine\n');
    }
  }
);

async function twoTabs(t) {
  const root = plainRoot(t);
  const entries = new PathMap();
  const channel = `slicc-kernel-dirs:record-${crypto.randomUUID()}`;
  const boot = async (_, options) => {
    setTestRootChannel(channel);
    try {
      return await createNodeKernel({ root, users: 'enforce', ...options });
    } finally {
      setTestRootChannel(undefined);
    }
  };
  const meta = new TightMeta(Number.POSITIVE_INFINITY, entries);
  const mine = await prepared(t, (...how) => [root, boot(...how)], {}, [], meta);
  const other = await boot(t, { meta: new MemoryMeta(Number.POSITIVE_INFINITY, entries) });
  t.after(() => other.terminate());
  return { ...mine, other };
}

const MEANWHILE = {
  'has it open': {
    act: (other) =>
      other.run(['jsmk', 'hold', 'new', 'theirs'], { user: 'alice', cwd: '/srv/own' }),
    until: async (as, other) => (await as('root', 'ls /tmp', '/', other)).stdout.includes('opened'),
    left: '-rw-r--r-- alice\ntheirs',
  },
  'has written into it': {
    act: (other) =>
      other.run(['bash', '-c', 'echo theirs >> new'], { user: 'alice', cwd: '/srv/own' }),
    waits: true,
    left: '-rw-r--r-- alice\ntheirs\n',
  },
  'has set its mode': {
    act: (other) => other.run(['chmod', '640', 'new'], { user: 'alice', cwd: '/srv/own' }),
    waits: true,
    left: '-rw-r----- alice\n',
  },
  'makes it too': {
    act: (other) =>
      other.run(['bash', '-c', 'umask 027; echo theirs | dd of=new conv=excl status=none'], {
        user: 'alice',
        cwd: '/srv/own',
      }),
    left: '-rw-r----- alice\ntheirs\n',
  },
};

for (const [what, { act, waits, until: ready, left }] of Object.entries(MEANWHILE))
  test(
    `a new file that there is no room to record stays where another tab ${what} in that moment`,
    timed(),
    async (t) => {
      const { meta, as, other, until } = await twoTabs(t);
      let acting;
      meta.meanwhile = async (path) => {
        if (acting || path !== '/srv/own/new') return;
        acting = act(other);
        if (waits) await acting;
        else if (ready) await until(() => ready(as, other));
        await sleep(100);
      };
      meta.full = true;
      assert.match((await as('alice', 'cp key new', '/srv/own')).stderr, NO_SPACE);
      assert.ok(acting);
      await as('root', 'touch /tmp/go', '/', other);
      const { status, stderr } = await acting;
      assert.deepEqual([status, stderr], [0, '']);
      const seen = await as('alice', `${LOOK}; cat new`, '/srv/own', other);
      assert.deepEqual(seen, { ...OK, stdout: left });
    }
  );
