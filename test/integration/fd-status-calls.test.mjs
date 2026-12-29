import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const HOSTS = [
  ['the blocking host', {}],
  ['the async (JSPI) host', { blocking: 'async' }],
];
const JSPI = typeof WebAssembly.Suspending === 'function';
const limits = (options) => ({
  timeout: 120_000,
  skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
});

async function boot(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  return kernel;
}

async function calls(t, run) {
  const counts = {};
  setTestSyscallHook(({ op }) => {
    counts[op] = (counts[op] ?? 0) + 1;
  });
  t.after(() => setTestSyscallHook(undefined));
  const got = await run();
  setTestSyscallHook(undefined);
  assert.deepEqual([got.status, got.stderr], [0, '']);
  return counts;
}

async function perStep(t, run) {
  const few = await calls(t, () => run(10));
  const many = await calls(t, () => run(60));
  return (op) => ((many[op] ?? 0) - (few[op] ?? 0)) / 50;
}

const SMALL_IO = `import os, select, socket, sys, threading
kind, where, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
if kind == 'pipe':
    r, w = os.pipe()
elif kind == 'socketpair':
    a, b = socket.socketpair()
    r, w = a.fileno(), b.fileno()
else:
    listener = socket.create_server(('127.0.0.1', 0))
    b = socket.create_connection(listener.getsockname())
    a = listener.accept()[0]
    r, w = a.fileno(), b.fileno()
p = select.poll()
p.register(r, select.POLLIN)
seen = []
def loop():
    for _ in range(n):
        assert os.write(w, b'x') == 1
        assert p.poll(10000) == [(r, select.POLLIN)]
        assert os.read(r, 8) == b'x'
        seen.append(1)
if where == 'thread':
    t = threading.Thread(target=loop)
    t.start()
    t.join()
else:
    loop()
assert len(seen) == n`;

for (const [host, options] of HOSTS)
  test(
    `a small write, poll and read in WASIX on ${host} ask the kernel for the status of the descriptor once`,
    limits(options),
    async (t) => {
      const kernel = await boot(t, options);
      const base = fileURLToPath(
        new URL('../../node_modules/@ai-ecoverse/wasix-python/', import.meta.url)
      );
      for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
        if (!e.isFile() || e.name.endsWith('.a')) continue;
        const file = join(e.parentPath, e.name);
        const to = `/node_modules/@ai-ecoverse/wasix-python/${relative(base, file)}`;
        await kernel.writeFile(to, await readFile(file));
      }
      await kernel.writeFile('/tmp/small.py', SMALL_IO);
      for (const where of ['main', 'thread'])
        for (const kind of ['tcp', 'socketpair', 'pipe']) {
          const per = await perStep(t, (n) =>
            kernel.run(['python3', '/tmp/small.py', kind, where, String(n)])
          );
          assert.deepEqual(
            ['fd-write', 'fd-select', 'fd-read', 'fd-info'].map(per),
            [1, 1, 1, 1],
            `${kind} in the ${where} thread: fd-write, fd-select, fd-read, fd-info per step`
          );
        }
    }
  );

const GETFL = `(module
  (import "env" "__syscall_pipe2" (func $pipe2 (param i32 i32) (result i32)))
  (import "env" "__syscall_fcntl64" (func $fcntl (param i32 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param $n i32) (param i32) (result i32)
    (if (call $pipe2 (i32.const 2048) (i32.const 0x800)) (then (return (i32.const 1))))
    (loop $more
      (if (i32.ne (call $fcntl (i32.load (i32.const 2048)) (i32.const 3) (i32.const 0)) (i32.const 0x800))
        (then (return (i32.const 2))))
      (if (i32.ne (call $fcntl (i32.load (i32.const 2052)) (i32.const 3) (i32.const 0)) (i32.const 0x801))
        (then (return (i32.const 3))))
      (br_if $more (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))
    (i32.const 0)))`;

for (const [host, options] of HOSTS)
  test(
    `F_GETFL in an Emscripten program the kernel runs itself on ${host} is one kernel call, with the access mode and O_NONBLOCK`,
    limits(options),
    async (t) => {
      const kernel = await boot(t, { emscripten: 'kernel', ...options });
      const wabt = await wabtInit();
      const mod = wabt.parseWat('getfl.wat', GETFL);
      const at = '/node_modules/getfl';
      await kernel.writeFile(`${at}/main.wasm`, new Uint8Array(mod.toBinary({}).buffer));
      mod.destroy();
      const glue = new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url);
      await kernel.writeFile(`${at}/main.js`, await readFile(glue));
      const commands = { getfl: { glue: 'main.js', wasm: 'main.wasm' } };
      await kernel.writeFile(
        `${at}/package.json`,
        JSON.stringify({ slicc: { abi: 'emscripten', commands } })
      );
      const per = await perStep(t, (n) => kernel.run(['getfl', ...Array(n - 1).fill('x')]));
      assert.equal(per('fd-info'), 2, 'fd-info for one F_GETFL on each end');
    }
  );
