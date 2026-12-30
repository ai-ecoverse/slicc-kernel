import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const TIMEOUT = 180_000;
const JSPI = typeof WebAssembly.Suspending === 'function';
const HOSTS = {
  'on the ordinary host': {},
  "with emscripten: 'kernel'": { emscripten: 'kernel' },
  'on the async host': { emscripten: 'kernel', blocking: 'async' },
};
const skipped = ({ blocking }) =>
  blocking === 'async' && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;

const PYTHON = `
import fcntl, os, select, socket, sys
out = os.dup(1)
spare = os.dup(0)
def say(*words): os.write(out, (' '.join(map(str, words)) + '\\n').encode())
def close(x): x.close() if hasattr(x, 'close') else os.close(x)
def first(what, make):
    os.close(0)
    got = make()
    say(what, *[x.fileno() if hasattr(x, 'fileno') else x for x in got][:1])
    for x in got: close(x)
    os.dup2(spare, 0)
first('file', lambda: [os.open('/tmp/f', os.O_RDONLY)])
first('new file', lambda: [os.open('/tmp/new', os.O_WRONLY | os.O_CREAT)])
first('device', lambda: [os.open('/dev/null', os.O_RDWR)])
first('directory', lambda: [os.open('/tmp', os.O_RDONLY)])
first('fifo', lambda: [os.open('/tmp/fifo', os.O_RDWR)])
first('dup', lambda: [os.dup(1)])
first('F_DUPFD 0', lambda: [fcntl.fcntl(1, fcntl.F_DUPFD, 0)])
first('pipe', lambda: os.pipe())
first('socket', lambda: [socket.socket()])
first('socketpair', lambda: socket.socketpair())
first('epoll', lambda: [select.epoll()])
server = socket.create_server(('127.0.0.1', 0))
client = socket.create_connection(server.getsockname())
first('accept', lambda: [server.accept()[0]])
say('F_DUPFD 40', fcntl.fcntl(1, fcntl.F_DUPFD, 40))
`;
const PYTHON_SAYS = [
  'file 0',
  'new file 0',
  'device 0',
  'directory 0',
  'fifo 0',
  'dup 0',
  'F_DUPFD 0 0',
  'pipe 0',
  'socket 0',
  'socketpair 0',
  'epoll 0',
  'accept 0',
  'F_DUPFD 40 40',
];

const DAEMON = `
import os, subprocess, sys
out = os.dup(1)
os.set_inheritable(out, False)
def say(*words): os.write(out, (' '.join(map(str, words)) + '\\n').encode())
for fd in 0, 1, 2: os.close(fd)
got = [os.open('/dev/null', os.O_RDWR), os.open('/tmp/log', os.O_WRONLY | os.O_CREAT), os.dup(1)]
say(*got)
for fd in 0, 1, 2: os.set_inheritable(fd, True)
print('printed', flush=True)
print('error', file=sys.stderr, flush=True)
subprocess.run(['bash', '-c', 'echo child; echo child error >&2; cat'])
say(open('/tmp/log').read().replace('\\n', ','))
os.close(2)
try: os.write(2, b'lost')
except OSError as e: say(e.strerror)
second = open('/tmp/second', 'w')
say(second.fileno())
`;

const JS = `export default async (ctx) => {
  const said = [];
  const first = async (what, make, fds = (got) => [got]) => {
    await ctx.close(0).catch(() => {});
    const got = fds(await make());
    said.push(what + ' ' + got[0]);
    for (const fd of got) await ctx.close(fd);
  };
  await first('file', () => ctx.open('/tmp/f', { read: true }), (file) => [file.fd]);
  await first('pipe', () => ctx.pipe(), (ends) => ends);
  await first('socketpair', () => ctx.socketpair(), (ends) => ends);
  await ctx.write(1, said.join('\\n'));
  return 0;
};`;

const memory = `(memory (export "memory") 2)
  (data (i32.const 1024) "/tmp/f")
  (data (i32.const 1040) "tmp/f")`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_prestat_get" (func $prestat (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  ${memory}
  (func (export "_start")
    (if (call $close (i32.const 0)) (then (call $exit (i32.const 101))))
    (if (call $prestat (i32.const 3) (i32.const 8)) (then (call $exit (i32.const 102))))
    (if (call $open (i32.const 3) (i32.const 1) (i32.const 1040) (i32.const 5)
      (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 16))
      (then (call $exit (i32.const 103))))
    (call $exit (i32.add (i32.const 40) (i32.load (i32.const 16))))))`;

const MAKES = {
  file: '(call $openat (i32.const -100) (i32.const 1024) (i32.const 0) (i32.const 0))',
  directory: '(call $openat (i32.const -100) (i32.const 1056) (i32.const 0) (i32.const 0))',
  dup: '(call $dup (i32.const 1))',
  pipe: '(i32.add (call $pipe (i32.const 16)) (i32.load (i32.const 16)))',
  socket:
    '(call $socket (i32.const 1) (i32.const 1) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0))',
};
const emscripten = (make) => `(module
  (import "env" "__syscall_openat" (func $openat (param i32 i32 i32 i32) (result i32)))
  (import "env" "__syscall_dup" (func $dup (param i32) (result i32)))
  (import "env" "__syscall_pipe" (func $pipe (param i32) (result i32)))
  (import "env" "__syscall_socket" (func $socket (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  ${memory}
  (data (i32.const 1056) "/tmp\\00")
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
  (func (export "__main_argc_argv") (param i32 i32) (result i32)
    (if (call $close (i32.const 0)) (then (return (i32.const 101))))
    (i32.add (i32.const 40) ${make})))`;

async function put(kernel, name, abi, wat) {
  const wabt = await wabtInit();
  const mod = wabt.parseWat(`${name}.wat`, wat);
  const at = `/node_modules/${name}`;
  await kernel.writeFile(`${at}/main.wasm`, new Uint8Array(mod.toBinary({}).buffer));
  mod.destroy();
  const command = { wasm: 'main.wasm', ...(abi === 'emscripten' && { glue: 'main.js' }) };
  await kernel.writeFile(
    `${at}/package.json`,
    JSON.stringify({ slicc: { abi, commands: { [name]: command } } })
  );
}

async function boot(t, options, packages = []) {
  const kernel = await createNodeKernel({ users: 'off', ...options });
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  await kernel.writeFile('/tmp/f', 'content');
  return kernel;
}

for (const [host, options] of Object.entries(HOSTS)) {
  const limits = { timeout: TIMEOUT, skip: skipped(options) };
  const shell = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];

  test(
    `Python gets the lowest free number for each kind of descriptor, ${host}`,
    limits,
    async (t) => {
      const kernel = await boot(t, options, shell);
      await kernel.writeFile('/tmp/numbers.py', PYTHON);
      const { status, stdout, stderr } = await kernel.run([
        'bash',
        '-c',
        'mkfifo /tmp/fifo; python3 /tmp/numbers.py',
      ]);
      assert.deepEqual([stdout.trimEnd().split('\n'), stderr, status], [PYTHON_SAYS, '', 0]);
    }
  );

  test(
    `a Python program that goes into the background gets 0, 1 and 2 back, and its child writes there, ${host}`,
    limits,
    async (t) => {
      const kernel = await boot(t, options, shell);
      await kernel.writeFile('/tmp/daemon.py', DAEMON);
      const { status, stdout, stderr } = await kernel.run(['python3', '/tmp/daemon.py']);
      assert.deepEqual(
        [stdout.trimEnd().split('\n'), stderr, status],
        [['0 1 2', 'printed,error,child,child error,', 'Bad file descriptor', '2'], '', 0]
      );
    }
  );

  test(
    `a WASI program gets the lowest free number and keeps its preopened folders, ${host}`,
    limits,
    async (t) => {
      const kernel = await boot(t, options);
      await put(kernel, 'lowwasi', 'wasi', WASI);
      assert.deepEqual(await kernel.run(['lowwasi']), { status: 40, stdout: '', stderr: '' });
    }
  );

  if (options.emscripten)
    test(
      `an Emscripten program gets the lowest free number for each kind of descriptor, ${host}`,
      limits,
      async (t) => {
        const kernel = await boot(t, options);
        const glue = await readFile(new URL('fixtures/fallocfd/bin/fallocfd', import.meta.url));
        const got = {};
        for (const [what, make] of Object.entries(MAKES)) {
          await put(kernel, `low${what}`, 'emscripten', emscripten(make));
          await kernel.writeFile(`/node_modules/low${what}/main.js`, glue);
          const { status, stderr } = await kernel.run([`low${what}`]);
          got[what] = stderr || status;
        }
        assert.deepEqual(got, Object.fromEntries(Object.keys(MAKES).map((what) => [what, 40])));
      }
    );
}

test('a JS program gets the lowest free number', { timeout: TIMEOUT }, async (t) => {
  const kernel = await boot(t, {});
  await kernel.writeFile('/node_modules/lowjs/main.mjs', JS);
  await kernel.writeFile(
    '/node_modules/lowjs/package.json',
    JSON.stringify({ slicc: { commands: { lowjs: { abi: 'js', module: 'main.mjs' } } } })
  );
  const { status, stdout, stderr } = await kernel.run(['lowjs']);
  assert.deepEqual([stdout, stderr, status], ['file 0\npipe 0\nsocketpair 0', '', 0]);
});
