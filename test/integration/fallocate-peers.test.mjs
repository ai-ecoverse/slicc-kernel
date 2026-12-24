import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel, setTestSyscallHook } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { install } from './cut-guests.mjs';

const TIMEOUT = { timeout: 60_000 };
const START = 'abcdef';
const SIZE = 9;
const RECORD = '0123456789ABCDEFGHIJZ';

const wasi = (open, imports = '') => `(module
  ${imports}
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_allocate" (func $allocate (param i32 i64 i64) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "f")
  (data (i32.const 16) "\\18\\00\\00\\00\\03\\00\\00\\00ok\\0a")
  (func (export "_start") (local $fd i32) (local $err i32)
    ${open}
    (local.set $err (call $allocate (local.get $fd) (i64.const 0) (i64.const ${SIZE})))
    (if (local.get $err) (then (call $exit (local.get $err))))
    (drop (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 8)))))`;

const HANDED = '(local.set $fd (i32.const 0))';
const OPENED = `(if (call $open (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 1)
      (i32.const 0) (i64.const 0x1fffffff) (i64.const 0) (i32.const 0) (i32.const 8))
      (then (call $exit (i32.const 1))))
    (local.set $fd (i32.load (i32.const 8)))`;
const WASIX = '(import "wasix_32v1" "prctl" (func (param i32 i32 i32) (result i32)))';
const WASI = {
  allocfd: wasi(HANDED),
  allocown: wasi(OPENED),
  xallocfd: wasi(HANDED, WASIX),
  xallocown: wasi(OPENED, WASIX),
};

const EMOWN = `(module
  (import "env" "__syscall_openat" (func $open (param i32 i32 i32 i32) (result i32)))
  (import "env" "__syscall_fallocate" (func $allocate (param i32 i32 i64 i64) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (data (i32.const 1024) "f")
  (data (i32.const 1040) "\\18\\04\\00\\00\\03\\00\\00\\00ok\\0a")
  (global $sp (mut i32) (i32.const 65536))
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param i32 i32) (result i32) (local $fd i32)
    (local.set $fd (call $open (i32.const -100) (i32.const 1024) (i32.const 2) (i32.const 0)))
    (if (i32.lt_s (local.get $fd) (i32.const 0)) (then (return (i32.const 1))))
    (if (call $allocate (local.get $fd) (i32.const 0) (i64.const 0) (i64.const ${SIZE}))
      (then (return (i32.const 2))))
    (drop (call $write (i32.const 1) (i32.const 1040) (i32.const 1) (i32.const 1056)))
    (i32.const 0)))`;

const RUNTIMES = {
  'a program in its glue': {
    shared: `fallocfd 7 0 ${SIZE}`,
    own: `ownalloc 3 0 ${SIZE} /tmp/f`,
  },
  'a WASI program': { shared: 'allocfd <&7', own: 'allocown' },
};

const DESCRIPTORS = {
  shared: {
    name: 'a descriptor it shares with its shell',
    grows: ({ op }) => op === 'fd-resize',
  },
  own: {
    name: 'a descriptor only it has',
    grows: ({ request }) => request === 'truncate',
  },
};

const WRITERS = {
  'the shell through the same descriptor': async ({ first }) => {
    await first.writeFile('/tmp/held', '');
    const wrote = () => first.readFile('/tmp/wrote').catch(() => undefined);
    while (!(await wrote())) await new Promise((r) => setTimeout(r, 5));
  },
  'another process that opened the file': ({ first }) => write(first),
  'a process in another tab': ({ second }) => write(second),
};

async function write(kernel) {
  const r = await kernel.run(['bash', '-c', `printf ${RECORD} 1<>f`], { cwd: '/tmp' });
  assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
}

async function tabs(t, options = {}) {
  const root = memoryRoot();
  const channel = `slicc-kernel-dirs:fallocate-${crypto.randomUUID()}`;
  const boot = async () => {
    setTestRootChannel(channel);
    try {
      const kernel = await createNodeKernel({ root, ...options });
      t.after(() => kernel.terminate());
      return kernel;
    } finally {
      setTestRootChannel(undefined);
    }
  };
  const first = await boot();
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(first, name);
  const fixture = new URL('fixtures/fallocfd/', import.meta.url);
  const wasm = await readFile(new URL('bin/fallocfd.wasm', fixture));
  const glue = await readFile(new URL('bin/fallocfd', fixture), 'utf8');
  const main = 'function callMain(args=[]){';
  assert.ok(glue.includes(main));
  const opening = glue.replace(main, `${main}FS.open(args.pop(),2);`);
  for (const [name, source] of [
    ['fallocfd', glue],
    ['ownalloc', opening],
  ]) {
    const at = `/node_modules/${name}`;
    const commands = { [name]: { glue: 'main.js', wasm: 'main.wasm' } };
    await first.writeFile(`${at}/main.js`, source);
    await first.writeFile(`${at}/main.wasm`, wasm);
    await first.writeFile(
      `${at}/package.json`,
      JSON.stringify({ slicc: { abi: 'emscripten', commands } })
    );
  }
  const wabt = await wabtInit();
  for (const [name, wat] of Object.entries({ ...WASI, emown: EMOWN })) {
    const mod = wabt.parseWat(`${name}.wat`, wat);
    await first.writeFile(
      `/node_modules/${name}/main.wasm`,
      new Uint8Array(mod.toBinary({}).buffer)
    );
    mod.destroy();
    await first.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { abi: 'wasi', commands: { [name]: { wasm: 'main.wasm' } } } })
    );
  }
  await first.writeFile('/node_modules/emown/main.js', glue);
  const emown = { glue: 'main.js', wasm: 'main.wasm' };
  await first.writeFile(
    '/node_modules/emown/package.json',
    JSON.stringify({ slicc: { abi: 'emscripten', commands: { emown } } })
  );
  const stored = async () => {
    const file = await (await root.getDirectoryHandle('tmp')).getFileHandle('f');
    return (await file.getFile()).text();
  };
  return { first, second: await boot(), stored };
}

for (const [runtime, commands] of Object.entries(RUNTIMES))
  for (const [descriptor, { name, grows }] of Object.entries(DESCRIPTORS))
    for (const [writer, writes] of Object.entries(WRITERS)) {
      const through = writer.endsWith('the same descriptor');
      if (through && descriptor === 'own') continue;
      test(
        `fallocate by ${runtime} on ${name} keeps what ${writer} wrote past the new end while the call was on its way: neither the size nor a byte is lost`,
        TIMEOUT,
        async (t) => {
          const { first, second, stored } = await tabs(t);
          await first.writeFile('/tmp/f', START);
          const gate = barrier(t, grows);
          const script = [
            descriptor === 'shared' ? 'exec 7<>f' : ':',
            ...(through
              ? [
                  `${commands[descriptor]} & until [ -e held ]; do sleep 0.01; done`,
                  `printf ${RECORD} >&7; : > wrote; wait`,
                ]
              : [commands[descriptor]]),
          ].join('\n');
          const growing = first.run(['bash', '-c', script], { cwd: '/tmp' });
          const at = await Promise.race([gate.reached, growing]);
          assert.equal(at, 'held', 'the call never reached the resize');
          await writes({ first, second });
          gate.resume();
          assert.deepEqual(await growing, { status: 0, stdout: 'ok\n', stderr: '' });
          const left = await stored();
          assert.equal(
            left,
            RECORD,
            `the file holds ${left.length} bytes: ${JSON.stringify(left)}`
          );
        }
      );
    }

const KERNEL = { emscripten: 'kernel' };
const ASYNC = { ...KERNEL, blocking: 'async' };
const JSPI = typeof WebAssembly.Suspending === 'function';
const X = { shared: 'xallocfd <&7', own: 'xallocown' };
const EM = { shared: `fallocfd 7 0 ${SIZE}`, own: 'emown' };
const withoutJspi = (options) =>
  options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;

for (const [runtime, options, commands, by = 'another process'] of [
  ['a WASIX program', {}, X],
  ['a WASI program on the async host', ASYNC, RUNTIMES['a WASI program']],
  ['a WASIX program on the async host', ASYNC, X],
  ['an Emscripten program the kernel runs itself', KERNEL, EM],
  ['an Emscripten program the kernel runs itself', KERNEL, EM, 'a process in another tab'],
  ['an Emscripten program on the async host', ASYNC, EM],
  ['an Emscripten program on the async host', ASYNC, EM, 'a process in another tab'],
])
  test(`fallocate by ${runtime} keeps what ${by} wrote past the new end while the call was on its way, on a shared descriptor and on its own`, {
    timeout: 120_000,
    skip: withoutJspi(options),
  }, async (t) => {
    const { first, second, stored } = await tabs(t, options);
    const got = {};
    for (const [descriptor, { grows }] of Object.entries(DESCRIPTORS)) {
      await first.writeFile('/tmp/f', START);
      const gate = barrier(t, grows);
      const script = `${descriptor === 'shared' ? 'exec 7<>f; ' : ''}${commands[descriptor]}`;
      const growing = first.run(['bash', '-c', script], { cwd: '/tmp' });
      const at = await Promise.race([gate.reached, growing]);
      assert.equal(at, 'held', `the call never reached the resize: ${JSON.stringify(at)}`);
      await write(by === 'another process' ? first : second);
      gate.resume();
      got[descriptor] = [await growing, await stored()];
    }
    const want = [{ status: 0, stdout: 'ok\n', stderr: '' }, RECORD];
    assert.deepEqual(got, { shared: want, own: want });
  });

for (const [runtime, commands] of Object.entries(RUNTIMES))
  test(
    `fallocate by ${runtime} still grows a file nobody else writes, with zeros, and never shortens it`,
    TIMEOUT,
    async (t) => {
      const { first, stored } = await tabs(t);
      const zeros = '\0'.repeat(SIZE - START.length);
      for (const [descriptor, script] of [
        ['shared', `exec 7<>f; ${commands.shared}`],
        ['own', commands.own],
      ])
        for (const [before, after] of [
          [START, START + zeros],
          [RECORD, RECORD],
        ]) {
          await first.writeFile('/tmp/f', before);
          const r = await first.run(['bash', '-c', script], { cwd: '/tmp' });
          assert.deepEqual(r, { status: 0, stdout: 'ok\n', stderr: '' }, descriptor);
          assert.equal(await stored(), after, descriptor);
        }
    }
  );

function barrier(t, grows) {
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  setTestSyscallHook(async (call) => {
    if (!grows(call)) return;
    setTestSyscallHook(undefined);
    reached.resolve('held');
    await resume.promise;
  });
  t.after(() => setTestSyscallHook(undefined));
  t.after(() => resume.resolve());
  return { reached: reached.promise, resume: resume.resolve };
}

async function raced(t, kernel, cwd, script) {
  const gate = barrier(t, DESCRIPTORS.shared.grows);
  const growing = kernel.run(['bash', '-c', script], { cwd });
  assert.equal(await Promise.race([gate.reached, growing]), 'held');
  await WRITERS['the shell through the same descriptor']({ first: kernel });
  gate.resume();
  return growing;
}

const HELD = [
  `${RUNTIMES['a program in its glue'].shared} & until [ -e /tmp/held ]; do sleep 0.01; done`,
  `printf ${RECORD} >&7; : > /tmp/wrote; wait`,
].join('\n');

for (const [name, change, show, want] of [
  ['renamed', 'mv f g; bash -c "printf new > f"', 'cat g; echo; cat f', [RECORD, 'new']],
  ['unlinked', 'rm f; printf new > f', 'cat /dev/fd/7; echo; cat f', [RECORD, 'new']],
])
  test(
    `fallocate on a descriptor whose file was ${name} grows that file, keeps what another process wrote past the new end meanwhile, and leaves the file now at the name alone`,
    TIMEOUT,
    async (t) => {
      const { first } = await tabs(t);
      await first.writeFile('/tmp/f', START);
      const r = await raced(t, first, '/tmp', `exec 7<>f; ${change}; ${HELD}; ${show}`);
      assert.deepEqual(r, { status: 0, stdout: ['ok', ...want].join('\n'), stderr: '' });
    }
  );

test(
  'fallocate on /dev/shm keeps what another process wrote past the new end meanwhile, and grows a file with zeros',
  TIMEOUT,
  async (t) => {
    const { first } = await tabs(t);
    const start = `printf ${START} > f; exec 7<>f`;
    const r = await raced(t, first, '/dev/shm', `${start}; ${HELD}; cat f`);
    assert.deepEqual(r, { status: 0, stdout: `ok\n${RECORD}`, stderr: '' });
    const alone = `${start}; fallocfd 7 0 ${SIZE}; stat -c %s f; tr '\\0' . < f`;
    assert.deepEqual(await first.run(['bash', '-c', alone], { cwd: '/dev/shm' }), {
      status: 0,
      stdout: `ok\n${SIZE}\n${START.padEnd(SIZE, '.')}`,
      stderr: '',
    });
  }
);

const PLAIN = `
const errno = (code) => Object.assign(new Error(code), { code });
export default function () {
  const files = new Map([['/f', new TextEncoder().encode('${START}')]]);
  const handles = new Map();
  let last = 0;
  const sized = (bytes, size) => {
    const next = new Uint8Array(size);
    next.set(bytes.subarray(0, size));
    return next;
  };
  return {
    capabilities: { attrTtl: 0, ranges: true },
    handlers: {
      async getattr(p) {
        if (p === '/') return { kind: 'directory', size: 0, mtime: 0, mode: 0o40777 };
        if (!files.has(p)) throw errno('ENOENT');
        return { kind: 'file', size: files.get(p).length, mtime: 0, mode: 0o100666 };
      },
      readdir: async () => [...files.keys()].map((p) => ({ name: p.slice(1), kind: 'file' })),
      async open(p) {
        if (!files.has(p)) throw errno('ENOENT');
        handles.set(++last, p);
        return last;
      },
      read: async (h, at, n) => files.get(handles.get(h)).slice(at, at + n),
      async write(h, at, bytes) {
        const p = handles.get(h);
        const now = files.get(p);
        const next = sized(now, Math.max(now.length, at + bytes.length));
        next.set(bytes, at);
        files.set(p, next);
      },
      release: async (h) => void handles.delete(h),
      async setattr(p, { size }) {
        if (size !== undefined) files.set(p, sized(files.get(p), size));
      },
    },
  };
}
`;

for (const [where, options] of [
  ['', {}],
  [', by an Emscripten program the kernel runs itself,', KERNEL],
  [', by an Emscripten program on the async host,', ASYNC],
])
  test(`fallocate on a mount whose driver can't grow a file in one step${where} is ENOTSUP and leaves it alone, or succeeds if it is long enough already, and ftruncate still cuts and grows it`, {
    timeout: 120_000,
    skip: withoutJspi(options),
  }, async (t) => {
    const { first } = await tabs(t, options);
    const slicc = { filesystems: { plain: { module: 'd.mjs' } } };
    await first.writeFile('/node_modules/plainfs/package.json', JSON.stringify({ slicc }));
    await first.writeFile('/node_modules/plainfs/d.mjs', PLAIN);
    await first.run(['bash', '-c', 'mkdir -p /mnt/p'], { cwd: '/' });
    const mounted = await first.mount({ type: 'plain', source: 'none', target: '/mnt/p' });
    assert.equal(mounted.state, 'ok');
    const show = "stat -c %s f; tr '\\0' . < f; echo";
    const script = [
      `exec 7<>f; fallocfd 7 0 ${SIZE}; ${show}`,
      `fallocfd 7 0 ${START.length}; ${show}`,
      `truncate -s 8 f; ${show}; truncate -s 2 f; ${show}`,
    ].join('\n');
    const r = await first.run(['bash', '-c', script], { cwd: '/mnt/p' });
    assert.deepEqual(r.stdout.split('\n'), [
      'Not supported',
      '6',
      START,
      'ok',
      '6',
      START,
      '8',
      `${START}..`,
      '2',
      'ab',
      '',
    ]);
    assert.equal(r.stderr, '');
  });

function accessible(file, log) {
  let bytes;
  const open = async () => {
    bytes ??= new Uint8Array(await (await file.getFile()).arrayBuffer());
    const put = (next) => {
      bytes = next;
    };
    return {
      getSize: () => bytes.length,
      write(data, { at }) {
        const next = new Uint8Array(Math.max(bytes.length, at + data.length));
        next.set(bytes);
        next.set(data, at);
        put(next);
        log.push(`write ${at}+${data.length}`);
        return data.length;
      },
      truncate(size) {
        const next = new Uint8Array(size);
        next.set(bytes.subarray(0, size));
        put(next);
        log.push(`truncate ${size}`);
      },
      flush() {},
      close() {},
    };
  };
  file.createSyncAccessHandle = open;
  file.getFile = async () => new File([bytes ?? new Uint8Array(0)], file.name);
}

test(
  "with access handles, a grow waits for another tab's append under the file's lock, then compares the size the file has by then, and writes one byte instead of setting a size",
  TIMEOUT,
  async (t) => {
    const root = memoryRoot();
    const file = await root.getFileHandle('f', { create: true });
    const log = [];
    accessible(file, log);
    const [meta, channel] = [new MemoryMeta(), crypto.randomUUID()];
    const options = { ranged: true, locks: navigator.locks };
    const tabs = [0, 1].map(() => new OpfsFs(root, meta, channel, options));
    for (const tab of tabs) assert.ok(await tab.peers().joined());
    const [grower, writer] = tabs;
    const encoder = new TextEncoder();
    const text = async () => new TextDecoder().decode(await grower.readFileBuffer('/f'));
    await writer.pwrite('/f', 0, encoder.encode(START));
    log.length = 0;
    const appended = writer.append('/f', encoder.encode(RECORD));
    const grown = grower.truncate('/f', SIZE, { grow: true });
    await Promise.all([appended, grown]);
    assert.equal(await text(), START + RECORD);
    const last = START.length + RECORD.length - 1;
    assert.deepEqual(log, [`write ${last}+1`, `write ${START.length}+${RECORD.length}`]);
    await grower.truncate('/f', 40, { grow: true });
    assert.equal(await text(), (START + RECORD).padEnd(40, '\0'));
    assert.deepEqual(log.slice(2), ['write 39+1']);
    await grower.truncate('/f', 2);
    assert.equal(await text(), 'ab');
    assert.deepEqual(log.slice(3), ['truncate 2']);
  }
);

for (const [kernel, writer] of [
  ['the same kernel', 0],
  ['another tab', 1],
])
  for (const [name, write] of [
    ['a whole-file write', (fs) => fs.writeFile('/f', RECORD)],
    ['a copy over the file', (fs) => fs.copyFile('/record', '/f', {})],
    ['a write at an offset', (fs) => fs.pwrite('/f', 0, new TextEncoder().encode(RECORD))],
  ])
    test(
      `without access handles, ${name} by ${kernel} waits until a grow has replaced the file, so the grow doesn't put back the file it started from`,
      TIMEOUT,
      async () => {
        const root = memoryRoot();
        const [meta, channel] = [new MemoryMeta(), crypto.randomUUID()];
        const options = { ranged: true, locks: navigator.locks };
        const tabs = [0, 1].map(() => new OpfsFs(root, meta, channel, options));
        for (const tab of tabs) assert.ok(await tab.peers().joined());
        await tabs[0].writeFile('/record', RECORD);
        await tabs[0].writeFile('/f', START);
        const file = await root.getFileHandle('f');
        const proto = Object.getPrototypeOf(file);
        const { createWritable } = proto;
        const copied = Promise.withResolvers();
        const resume = Promise.withResolvers();
        proto.createWritable = async function (opts) {
          proto.createWritable = createWritable;
          const writable = await createWritable.call(this, opts);
          const close = writable.close.bind(writable);
          writable.close = async () => {
            copied.resolve();
            await resume.promise;
            await close();
          };
          return writable;
        };
        const grown = tabs[0].truncate('/f', SIZE, { grow: true });
        await copied.promise;
        const written = write(tabs[writer]);
        await Promise.race([written, new Promise((r) => setTimeout(r, 200))]);
        resume.resolve();
        await Promise.all([grown, written]);
        assert.equal(await tabs[0].readFile('/f'), RECORD);
      }
    );
