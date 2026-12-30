import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { ChangeView, FileChanges } from '../../src/fs/changes.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { READAHEAD } from '../../src/fs/pages.ts';
import { RangedFile } from '../../src/fs/ranged.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { install } from './cut-guests.mjs';
import { createKernelOn, webkitDisk } from './webkit-opfs.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const SMALL = 'b'.repeat(18);
const LARGE = 'A'.repeat(2_500_000);
const OTHER = 'C'.repeat(2_500_000);
const PATH = '/tmp/f';
const STALE = /ESTALE|[Ss]tale file handle/;

const WAIT = `
import os, subprocess, sys, time
def wait():
    open('/tmp/ready', 'w').close()
    while not os.path.getsize('/tmp/go'): time.sleep(0.02)
`;
const TWICE = `${WAIT}
one = os.open('${PATH}', os.O_RDONLY)
def read(fd, at):
    try: return os.pread(fd, 1, at).decode()
    except OSError as err: return 'stale' if err.errno == __import__('errno').ESTALE else str(err)
said = [read(one, 0)]
wait()
two = os.open('${PATH}', os.O_RDONLY)
said += [read(one, 5), read(two, 5), read(one, 5), read(one, 0), read(one, 5)]
print(*said)
`;
const HANDED = `${WAIT}
fd = os.open('${PATH}', os.O_RDONLY)
os.write(1, os.read(fd, 1))
wait()
sys.exit(subprocess.run(['cat'], stdin=fd).returncode)
`;
const COST = 4;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shown = (text) =>
  [...text.matchAll(/(.)\1*/g)].map(([run, char]) => `${char}*${run.length}`).join(' ') ||
  'nothing';

const JS = `export default async function main(ctx) {
  const file = await ctx.open('${PATH}');
  const out = ctx.stdout.getWriter();
  let at = 0;
  for (;;) {
    const bytes = await file.read(at, 100_000);
    if (bytes.length === 0) break;
    at += bytes.length;
    await out.write(bytes);
  }
  await file.close();
  return 0;
}`;
const PYTHON = `
import os, sys
fd = os.open('${PATH}', os.O_RDONLY)
while part := os.read(fd, 100_000):
    os.write(1, part)
`;

const FILES = {
  Node: (file) => file.arrayBuffer(),
  Chrome: async (file, now) => {
    if (now.size !== file.size || now.lastModified !== file.lastModified)
      throw new DOMException('the file has changed', 'NotReadableError');
    return file.arrayBuffer();
  },
};

function filed(getFile, bytes, look) {
  return async function () {
    if (this.name !== 'f') return getFile.call(this);
    await look();
    const file = await getFile.call(this);
    const part = (from, to) => ({
      name: file.name,
      size: to - from,
      lastModified: file.lastModified,
      slice: (start = 0, end = to - from) =>
        part(Math.min(to, from + start), Math.min(to, from + end)),
      arrayBuffer: async () => {
        await look();
        const now = new Uint8Array(await bytes(file, await getFile.call(this)));
        const out = new Uint8Array(to - from);
        out.set(now.subarray(from, to));
        return out.buffer;
      },
      text: async () => new TextDecoder().decode(await part(from, to).arrayBuffer()),
    });
    return part(0, file.size);
  };
}

function hooked(root, change) {
  const seen = new WeakMap();
  const wrap = (handle) => {
    const known = seen.get(handle);
    if (known) return known;
    if (handle.kind === 'file') handle.getFile = change(handle.getFile);
    else {
      for (const name of ['getFileHandle', 'getDirectoryHandle']) {
        const get = handle[name].bind(handle);
        handle[name] = async (...args) => wrap(await get(...args));
      }
    }
    seen.set(handle, handle);
    return handle;
  };
  return wrap(root);
}

async function onWebKit(options, channel) {
  const disk = webkitDisk();
  let at;
  const before = async (what, path) => {
    if (path === PATH && (what === 'getFile' || what === 'bytes')) await at?.();
  };
  const kernel = await createKernelOn(disk, options, disk.tab({ before }), channel);
  const { root } = disk.tab();
  const peer = new OpfsFs(root, new MemoryMeta(), channel, { ranged: true, aside: true });
  return { kernel, peer, onLook: (look) => (at = look) };
}

async function onStreams(options, channel, way) {
  let at;
  const plain = memoryRoot();
  if (way !== 'Node') Object.defineProperty(plain, 'directoryIdAt', { value: undefined });
  const root = hooked(plain, (getFile) => filed(getFile, FILES[way], async () => at?.()));
  setTestRootChannel(channel);
  const kernel = await createNodeKernel({ root, ranged: true, ...options }).finally(() =>
    setTestRootChannel(undefined)
  );
  const peer = new OpfsFs(root, new MemoryMeta(), channel, { ranged: true });
  return { kernel, peer, onLook: (look) => (at = look) };
}

async function tabs(t, { options = {}, way = 'Node', packages = [], js = false }) {
  const channel = `slicc-kernel-dirs:replaced-${crypto.randomUUID()}`;
  const { kernel, peer, onLook } = await (way === 'WebKit' ? onWebKit : onStreams)(
    options,
    channel,
    way
  );
  void t.after(() => kernel.terminate());
  await peer.peers().joined();
  for (const name of packages) await install(kernel, name);
  if (js) {
    const manifest = { name: 'jr', slicc: { commands: { jr: { abi: 'js', module: 'm.mjs' } } } };
    await kernel.writeFile('/node_modules/jr/package.json', JSON.stringify(manifest));
    await kernel.writeFile('/node_modules/jr/m.mjs', JS);
  }
  return { kernel, peer, onLook };
}

const HOSTS = [
  ['a program with its glue', { packages: ['wasm-coreutils'] }, ['cat', PATH]],
  [
    "emscripten: 'kernel'",
    { packages: ['wasm-coreutils'], options: { emscripten: 'kernel' } },
    ['cat', PATH],
  ],
  [
    'the async host',
    { packages: ['wasm-coreutils'], options: { emscripten: 'kernel', blocking: 'async' } },
    ['cat', PATH],
  ],
  ['a WASIX program', { packages: ['wasix-python'] }, ['python3', '-c', PYTHON]],
  ['a JS program', { js: true }, ['jr']],
];

const WAYS = ['Node', 'Chrome', 'WebKit'];
const TURN_MS = 15;
const needsJspi = (setUp) =>
  setUp.options?.blocking === 'async' && !JSPI && 'this Node has no JSPI';

async function atEveryStep(both, argv, was, heard, change, check) {
  const { kernel, onLook } = both;
  for (let step = 1; ; step++) {
    await kernel.writeFile(PATH, was);
    await pause(heard ? 110 : 5);
    let looks = 0;
    let done;
    onLook(async () => {
      if (++looks !== step) return;
      onLook(undefined);
      done = change(onLook);
      await Promise.race([done, pause(TURN_MS)]);
      if (heard) await pause(20);
    });
    const { status, stdout, stderr } = await kernel.run(argv);
    onLook(undefined);
    await done;
    await both.late;
    check(
      { status, stdout, stderr },
      `step ${step}, heard: ${heard}: ${status} ${shown(stdout)} ${stderr.slice(-200)}`
    );
    if (looks < step) return;
  }
}

for (const [host, setUp, argv] of HOSTS)
  for (const way of WAYS)
    test(`${host}, on files as ${way} has them: another tab writes a new file at any step, and the program gets all of one, or ESTALE (#3133)`, {
      timeout: 300_000,
      skip: needsJspi(setUp),
    }, async (t) => {
      const both = await tabs(t, { ...setUp, way });
      const ends = new Set();
      await both.kernel.writeFile('/tmp/other', OTHER);
      for (const [was, now, put = 'writeFile'] of [
        [SMALL, LARGE],
        [LARGE, SMALL],
        [LARGE, OTHER],
        [LARGE, OTHER, 'copyFile'],
      ])
        for (const heard of [false, true])
          await atEveryStep(
            both,
            argv,
            was,
            heard,
            () =>
              put === 'copyFile'
                ? both.peer.copyFile('/tmp/other', PATH, {})
                : both.peer.writeFile(PATH, now),
            ({ status, stdout, stderr }, step) => {
              const what = `${shown(was)} becomes ${shown(now)}: ${step}`;
              if (status === 0) assert.ok(stdout === was || stdout === now, what);
              else {
                assert.match(stderr, STALE, what);
                assert.ok(was.startsWith(stdout), what);
              }
              ends.add(status === 0 ? (stdout === was ? 'old' : 'new') : 'stale');
            }
          );
      assert.deepEqual([...ends].sort(), ['new', 'old', 'stale']);
    });

const encoded = (text) => new TextEncoder().encode(text);
const IN_PLACE = [
  [
    'appends',
    LARGE,
    (peer) => peer.append(PATH, encoded('+++')),
    (text) => [LARGE, `${LARGE}+++`].includes(text),
  ],
  [
    'shortens',
    LARGE,
    (peer) => peer.truncate(PATH, 2_000_000),
    (text) => LARGE.startsWith(text) && text.length >= 2_000_000,
  ],
  [
    'copies over',
    SMALL,
    async (peer) => {
      await peer.truncate(PATH, 0);
      await peer.pwrite(PATH, 0, encoded(OTHER));
    },
    (text) => [SMALL, OTHER, SMALL + OTHER.slice(SMALL.length)].includes(text),
  ],
];

for (const [host, setUp, argv] of HOSTS)
  for (const way of WAYS)
    test(`${host}, on files as ${way} has them: another tab changes the file in place at any step, and the program goes on with the new length, as on Linux (#3133)`, {
      timeout: 300_000,
      skip: needsJspi(setUp),
    }, async (t) => {
      const both = await tabs(t, { ...setUp, way });
      for (const [what, was, change, allowed] of IN_PLACE)
        for (const heard of [false, true]) {
          const ends = new Set();
          await atEveryStep(
            both,
            argv,
            was,
            heard,
            () => change(both.peer),
            ({ status, stdout }, step) => {
              assert.equal(status, 0, `${what}, ${step}`);
              assert.ok(allowed(stdout), `${what}, ${step}`);
              ends.add(stdout);
            }
          );
          assert.ok(ends.size > 1, what);
        }
    });

for (const [host, setUp, argv] of HOSTS)
  for (const way of WAYS)
    test(`${host}, on files as ${way} has them: another tab appends at any step and writes a new file a few steps later, and the program never gets a mix (#3133)`, {
      timeout: 300_000,
      skip: needsJspi(setUp),
    }, async (t) => {
      const both = await tabs(t, { ...setUp, way });
      for (const waited of [true, false])
        for (const later of [1, 2, 3])
          await atEveryStep(
            both,
            argv,
            LARGE,
            false,
            async (onLook) => {
              await both.peer.append(PATH, encoded('+++'));
              let left = later;
              onLook(async () => {
                if (--left > 0) return;
                onLook(undefined);
                const done = both.peer.writeFile(PATH, OTHER);
                both.late = done;
                await Promise.race([done, pause(waited ? TURN_MS : 0)]);
              });
            },
            ({ status, stdout, stderr }, step) => {
              const what = `${later} later, waited: ${waited}: ${step}`;
              if (status === 0) assert.ok([LARGE, `${LARGE}+++`, OTHER].includes(stdout), what);
              else assert.match(stderr, STALE, what);
            }
          );
    });

test('in one tab, reading a file costs no more calls to the browser than before (#3133)', async (t) => {
  let looks = 0;
  const root = memoryRoot();
  Object.defineProperty(root, 'directoryIdAt', { value: undefined });
  const kernel = await createNodeKernel({
    root: hooked(root, (getFile) => filed(getFile, FILES.Chrome, async () => looks++)),
    ranged: true,
  });
  void t.after(() => kernel.terminate());
  await install(kernel, 'wasm-coreutils');
  await kernel.writeFile(PATH, LARGE);
  await pause(110);
  looks = 0;
  assert.equal((await kernel.run(['cat', PATH])).stdout, LARGE);
  assert.equal(looks, COST);
});

test('a new file of the same size and the same millisecond: a program that has read nothing gets all of it, one that has read a part goes on in it (#3133)', async () => {
  const changes = new FileChanges();
  const view = new ChangeView(changes.sab);
  const file = { bytes: 'A'.repeat(3 * READAHEAD), count: 0 };
  const stat = () => ({ size: file.bytes.length, stamp: `${file.count}:7:${file.bytes.length}` });
  const io = { pread: (_, at, n) => encoded(file.bytes.slice(at, at + n)) };
  const opened = () =>
    new RangedFile(io, '/f', stat().size, undefined, { view, stat }, stat().stamp);
  const [fresh, begun] = [opened(), opened()];
  const text = (ranged, at) => new TextDecoder().decode(ranged.read(at, 3));
  assert.equal(text(begun, 0), 'AAA');
  Object.assign(file, { bytes: 'C'.repeat(3 * READAHEAD), count: 1 });
  changes.publish('/f');
  assert.equal(text(fresh, 0), 'CCC');
  assert.equal(text(begun, 3), 'CCC');
  assert.equal(begun.replaced, 0);
});

test('a file that is emptied and written again within a millisecond is never ESTALE (#3133)', () => {
  const view = new ChangeView(new FileChanges().sab);
  const stat = () => ({ size: 3, stamp: '0:7:3' });
  for (let empty = 1; empty < 9; empty++) {
    let left = empty;
    const pread = (_path, _at, _n, stamp) => {
      if (stamp !== undefined && left-- > 0)
        throw Object.assign(new Error('ESTALE'), { code: 'ESTALE' });
      return encoded('new');
    };
    const ranged = new RangedFile({ pread }, '/f', 3, undefined, { view, stat }, '0:7:3');
    assert.deepEqual(ranged.read(0, 3), encoded('new'));
  }
});

test('two descriptors of one file each remember what they have read (#3133)', async (t) => {
  const both = await tabs(t, { way: 'Chrome', packages: ['wasix-python'] });
  await both.kernel.writeFile(PATH, LARGE);
  await both.kernel.writeFile('/tmp/go', '');
  const reading = both.kernel.run(['python3', '-c', TWICE]);
  while (
    !(await both.kernel.readFile('/tmp/ready').then(
      () => true,
      () => false
    ))
  )
    await pause(20);
  await both.peer.writeFile(PATH, OTHER);
  await pause(50);
  await both.kernel.writeFile('/tmp/go', 'go');
  const { stdout, stderr } = await reading;
  assert.equal(stdout, 'A stale C stale C C\n', stderr);
});

test('a program that inherits a half-read file from another gets ESTALE too, once another tab has written a new one (#3133)', async (t) => {
  const both = await tabs(t, {
    way: 'Chrome',
    packages: ['wasm-bash', 'wasm-coreutils', 'wasix-python'],
  });
  await both.kernel.writeFile(PATH, LARGE);
  await both.kernel.writeFile('/tmp/go', '');
  const reading = both.kernel.run(['python3', '-c', HANDED]);
  while (
    !(await both.kernel.readFile('/tmp/ready').then(
      () => true,
      () => false
    ))
  )
    await pause(20);
  await both.peer.writeFile(PATH, OTHER);
  await both.kernel.writeFile('/tmp/go', 'go');
  const { status, stdout, stderr } = await reading;
  assert.equal(status, 1, shown(stdout));
  assert.equal(stdout, 'A');
  assert.match(stderr, STALE);
});
