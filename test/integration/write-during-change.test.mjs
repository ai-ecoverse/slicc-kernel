import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel, setTestSyscallHook } from '../../dist/testing.js';

const JSPI = typeof WebAssembly.Suspending === 'function';
const TIMEOUT = { timeout: 240_000 };
const WAIT = 30_000;
const OPENING = 200;
const LOG = '/tmp/log';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

function stops() {
  const armed = new Map();
  return {
    arm(kind) {
      const reached = Promise.withResolvers();
      const resume = Promise.withResolvers();
      armed.set(kind, { reached, resume });
      return { reached: reached.promise, resume: resume.resolve, fail: resume.reject };
    },
    async pass(kind) {
      const stop = armed.get(kind);
      if (!stop) return;
      armed.delete(kind);
      stop.reached.resolve();
      await stop.resume.promise;
    },
  };
}

function chromeLike(root, { pass }) {
  const files = new Map();
  const read = (blob) => {
    const { slice, arrayBuffer } = blob;
    blob.slice = (...args) => read(slice.apply(blob, args));
    blob.arrayBuffer = async () => {
      await pass('read');
      return arrayBuffer.call(blob);
    };
    return blob;
  };
  const proxy = (handle, own) =>
    new Proxy(handle, {
      get(target, key) {
        if (key in own) return own[key];
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const file = (handle) =>
    proxy(handle, {
      getFile: async () => {
        const got = read(await handle.getFile());
        await pass('stat');
        return got;
      },
      createWritable: async (options) => {
        const writable = await handle.createWritable(options);
        return proxy(writable, {
          write: async (data) => {
            await pass('write');
            return writable.write(data);
          },
        });
      },
    });
  const wrap = (handle) => {
    if (handle.kind === 'directory') return dir(handle);
    if (handle.name !== 'log') return handle;
    if (!files.has(handle)) files.set(handle, file(handle));
    return files.get(handle);
  };
  const dir = (handle) =>
    proxy(handle, {
      directoryIdAt: undefined,
      getDirectoryHandle: async (...args) => wrap(await handle.getDirectoryHandle(...args)),
      getFileHandle: async (...args) => wrap(await handle.getFileHandle(...args)),
      values: async function* () {
        for await (const child of handle.values()) yield wrap(child);
      },
    });
  return dir(root);
}

const PROGRAMS = {
  writer: `export default async function main(ctx) {
  const [, path, how] = ctx.argv;
  const f = how === 'sync'
    ? ctx.sync.open(path, { read: true, write: true })
    : await ctx.open(path, { read: true, write: true });
  const n = await f.write(0, new TextEncoder().encode('LATE'));
  await f.sync();
  const back = new TextDecoder().decode(await f.read(0, 100));
  await f.close();
  await ctx.write(1, 'wrote ' + n + ', read ' + back);
}`,
  opener: `export default async function main(ctx) {
  const f = await ctx.open(ctx.argv[1], { read: true });
  await f.close();
}`,
  steps: `export default async function main(ctx) {
  const [, path, ...steps] = ctx.argv;
  const f = await ctx.open(path, { read: true, write: true });
  const out = [];
  for (const step of steps) {
    const [kind, a, b] = step.split(':');
    try {
      if (kind === 'gate') await ctx.fs.mkdir('/tmp/' + a);
      else if (kind === 'write') await f.write(Number(a), new TextEncoder().encode(b));
      else if (kind === 'read')
        out.push(new TextDecoder().decode(await f.read(Number(a), Number(b))));
      else await f[kind]();
    } catch (err) {
      out.push(kind + ' ' + err.code);
    }
  }
  await ctx.write(1, out.join(' '));
}`,
};

let roots = 0;

async function booted(t, options = {}, packages = [], tabs = 1) {
  const { arm, pass } = stops();
  const memory = memoryRoot();
  const root = chromeLike(memory, { pass });
  const channel = `slicc-kernel-dirs:write-during-change-${process.pid}-${roots++}`;
  if (tabs > 1) setTestRootChannel(channel);
  const kernel = await createNodeKernel({ root, ...options });
  t.after(() => kernel.terminate());
  const peer =
    tabs > 1
      ? await createNodeKernel({ root: chromeLike(memory, { pass: async () => {} }) })
      : undefined;
  setTestRootChannel(undefined);
  if (peer) t.after(() => peer.terminate());
  for (const name of packages) await install(kernel, name);
  for (const [name, source] of Object.entries(PROGRAMS)) {
    const commands = { [name]: { abi: 'js', module: 'main.mjs' } };
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ name, slicc: { commands } })
    );
    await kernel.writeFile(`/node_modules/${name}/main.mjs`, source);
  }
  await kernel.writeFile('/tmp/.keep', '');
  setTestSyscallHook(async ({ op, path, request }) => {
    if (op === 'fd-write' || op === 'fd-pwrite') await pass('write call');
    if (op === 'fd-open-vfs' || op === 'fd-promote') await pass('open call');
    if (request === 'mkdir') await pass(path);
  });
  t.after(() => setTestSyscallHook(undefined));
  const heard = new Set();
  const client = await attachKernel(await kernel.connect());
  const watch = await client.fs.watch(['/tmp'], { recursive: true }, (change) => {
    for (const wake of [...heard]) wake(change.paths ?? []);
  });
  t.after(() => watch.close());
  const changedByPeer = async (text) => {
    const { promise, resolve } = Promise.withResolvers();
    const wake = (paths) => paths.includes(LOG) && resolve();
    heard.add(wake);
    await peer.writeFile(LOG, text);
    await inTime(promise, 'the change notice');
    heard.delete(wake);
  };
  const start = (argv) => ({ done: kernel.run(argv, { cwd: '/tmp' }) });
  const opening = async (argv = ['opener', LOG]) => {
    const stop = arm('open call');
    const { done } = start(argv);
    await by(stop, { done }, 'its open');
    const open = async () => {
      stop.resume();
      await sleep(OPENING);
    };
    return { done, open };
  };
  const text = async () =>
    new TextDecoder().decode(
      await (await (await memory.getDirectoryHandle('tmp')).getFileHandle('log'))
        .getFile()
        .then((f) => f.arrayBuffer())
    );
  return { kernel, arm, start, opening, text, changedByPeer };
}

const inTime = (promise, what) =>
  Promise.race([
    promise,
    sleep(WAIT, undefined, { ref: false }).then(() => {
      throw new Error(`waited too long for ${what}`);
    }),
  ]);

const by = (stop, run, what) =>
  inTime(
    Promise.race([
      stop.reached,
      run.done.then((r) => {
        throw new Error(`ended before ${what}: ${JSON.stringify(r)}`);
      }),
    ]),
    what
  );

const PYTHON = (thread) =>
  [
    'import os, threading',
    'late = lambda: os.write(1, b"LATE")',
    ...(thread ? ['t = threading.Thread(target=late)', 't.start()', 't.join()'] : ['late()']),
  ].join('\n');

const WRITERS = {
  'a JS program': ['writer', LOG, 'async'],
  'a JS program’s ctx.sync': ['writer', LOG, 'sync'],
  'an Emscripten program': ['bash', '-c', `/usr/bin/printf LATE 1<>${LOG}`],
  'a WASIX program': ['bash', '-c', `python3 -c '${PYTHON(false)}' 1<>${LOG}`],
  'a WASIX program’s thread': ['bash', '-c', `python3 -c '${PYTHON(true)}' 1<>${LOG}`],
};

const OPENER = ['bash', '-c', `/usr/bin/head -c 0 < ${LOG}`];

const ROUTES = [
  ['with the Emscripten glue', {}],
  ['with Emscripten run by the kernel', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];

for (const [where, options] of ROUTES) {
  const how = {
    ...TIMEOUT,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  };
  const packages = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];
  const writers = Object.entries(WRITERS).filter(
    ([name]) => !options.blocking || !name.startsWith('a JS')
  );

  test(
    `a write that is reading the page it changes while another program opens the file is in the file after sync and close, ${where} (#2777)`,
    how,
    async (t) => {
      const k = await booted(t, options, packages);
      const got = {};
      for (const [name, argv] of writers) {
        await k.kernel.writeFile(LOG, 'ORIGINAL');
        const call = k.arm('write call');
        const writer = k.start(argv);
        await by(call, writer, 'its write');
        const second = await k.opening(OPENER);
        const read = k.arm('read');
        call.resume();
        await by(read, writer, 'its page read');
        await second.open();
        read.resume();
        const wrote = await inTime(writer.done, 'the writer');
        assert.equal((await inTime(second.done, 'the opener')).status, 0);
        got[name] = [wrote.status, wrote.stdout, wrote.stderr, await k.text()];
      }
      assert.deepEqual(
        got,
        Object.fromEntries(
          writers.map(([name]) => [
            name,
            [0, name.startsWith('a JS') ? 'wrote 4, read LATEINAL' : '', '', 'LATEINAL'],
          ])
        )
      );
    }
  );

  test(
    `a write that is reading the page it changes while another tab rewrites the file is in the file after sync and close, over the other tab's bytes, which the program then reads, ${where} (#2777)`,
    how,
    async (t) => {
      const k = await booted(t, options, packages, 2);
      const got = {};
      for (const [name, argv] of writers) {
        await k.kernel.writeFile(LOG, 'ORIGINAL');
        const call = k.arm('write call');
        const writer = k.start(argv);
        await by(call, writer, 'its write');
        const read = k.arm('read');
        call.resume();
        await by(read, writer, 'its page read');
        await k.changedByPeer('PEERPEERPEER');
        read.resume();
        const wrote = await inTime(writer.done, 'the writer');
        got[name] = [wrote.status, wrote.stdout, wrote.stderr, await k.text()];
      }
      assert.deepEqual(
        got,
        Object.fromEntries(
          writers.map(([name]) => [
            name,
            [0, name.startsWith('a JS') ? 'wrote 4, read LATEPEERPEER' : '', '', 'LATEPEERPEER'],
          ])
        )
      );
    }
  );
}

test(
  'when saving a program’s bytes in the background fails while another program opens the file, the next sync saves them or reports the error, and never answers ok without them (#2777)',
  TIMEOUT,
  async (t) => {
    const k = await booted(t);
    await k.kernel.writeFile(LOG, 'ORIGINAL');
    const ready = k.arm('/tmp/ready');
    const writer = k.start([
      'steps',
      LOG,
      'gate:ready',
      'write:0:LATE',
      'gate:later',
      'sync',
      'read:0:100',
      'close',
    ]);
    await by(ready, writer, 'its open');
    const second = await k.opening();
    const saving = k.arm('write');
    const later = k.arm('/tmp/later');
    ready.resume();
    await by(saving, writer, 'its background save');
    await second.open();
    saving.fail(new DOMException('the quota is spent', 'QuotaExceededError'));
    assert.equal((await inTime(second.done, 'the opener')).status, 0);
    later.resume();
    const wrote = await inTime(writer.done, 'the writer');
    assert.deepEqual(
      [wrote.status, wrote.stdout, wrote.stderr, await k.text()],
      [0, 'LATEINAL', '', 'LATEINAL']
    );
  }
);

for (const [what, options, wait] of [
  ['in pages', {}, 'stat'],
  ['whole', { ranged: false }, 'read'],
])
  test(
    `another tab's rewrite that arrives while a program is reading the file ${what} is what the program reads next, and what its later write changes (#2777)`,
    TIMEOUT,
    async (t) => {
      const k = await booted(t, options, [], 2);
      await k.kernel.writeFile(LOG, 'ORIGINAL');
      const idle = k.arm('/tmp/idle');
      const reader = k.start([
        'steps',
        LOG,
        'read:0:100',
        'gate:idle',
        'read:0:100',
        'read:0:100',
        'write:0:LATE',
        'sync',
        'close',
      ]);
      await by(idle, reader, 'its first read');
      await k.changedByPeer('FIRSTPEER');
      const looking = k.arm(wait);
      idle.resume();
      await by(looking, reader, 'its second read');
      await k.changedByPeer('SECONDPEERREWRITE');
      looking.resume();
      const got = await inTime(reader.done, 'the reader');
      assert.equal(got.status, 0, got.stderr);
      const [first, , third] = got.stdout.split(' ');
      assert.deepEqual(
        [first, third, await k.text()],
        ['ORIGINAL', 'SECONDPEERREWRITE', 'LATENDPEERREWRITE']
      );
    }
  );

test(
  'another tab’s rewrite that arrives while a program holds bytes it has not saved is what the program reads around them once they are saved (#2777)',
  TIMEOUT,
  async (t) => {
    const k = await booted(t, {}, [], 2);
    await k.kernel.writeFile(LOG, 'ORIGINAL');
    const dirty = k.arm('/tmp/dirty');
    const writer = k.start([
      'steps',
      LOG,
      'read:0:100',
      'write:0:LATE',
      'gate:dirty',
      'sync',
      'read:0:100',
      'close',
    ]);
    await by(dirty, writer, 'its write');
    await k.changedByPeer('PEERPEERPEER');
    dirty.resume();
    const wrote = await inTime(writer.done, 'the writer');
    assert.deepEqual(
      [wrote.status, wrote.stdout, wrote.stderr, await k.text()],
      [0, 'ORIGINAL LATEPEERPEER', '', 'LATEPEERPEER']
    );
  }
);
