import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

const OLD = 'old contents of the file\n';

const PY = `import os, sys, threading
path, early, where = sys.argv[1:]
def run():
    if early == 'early': os.write(1, b'early\\n')
    f = os.open(path, os.O_WRONLY | os.O_TRUNC)
    print(os.fstat(f).st_size, os.lseek(f, 0, os.SEEK_CUR), end='', file=sys.stderr)
    os.write(f, b'new\\n')
    if early == 'early': os.write(1, b'late\\n')
if where == 'thread':
    t = threading.Thread(target=run)
    t.start()
    t.join()
else: run()
`;

const SHARED = `import os, sys
f = os.open('shared', os.O_RDWR | os.O_CREAT)
os.write(f, b'old contents')
os.dup2(f, 1)
t = os.open('/dev/stdout', os.O_WRONLY | os.O_TRUNC)
sizes = [os.fstat(fd).st_size for fd in (t, f, 1)]
os.write(t, b'new')
print(sizes, os.pread(f, 99, 0), file=sys.stderr)
os.unlink('shared')
t = os.open('/dev/stdout', os.O_WRONLY | os.O_TRUNC)
print(os.fstat(f).st_size, os.path.exists('shared'), end='', file=sys.stderr)
`;

const DROPPED = `import errno, os, sys
os.setuid(int(sys.argv[1]))
try: os.open('/dev/stdout', os.O_WRONLY | os.O_TRUNC)
except OSError as e: print(errno.errorcode[e.errno], end='', file=sys.stderr)
else: print('opened', end='', file=sys.stderr)
`;

const wasi = (path) => `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 32) "new\\0a")
  (data (i32.const 48) "\\20\\00\\00\\00\\04\\00\\00\\00")
  (data (i32.const 128) "${path}")
  (func $check (param $err i32) (if (local.get $err) (then (call $exit (local.get $err)))))
  (func (export "_start")
    (call $check (call $open (i32.const 3) (i32.const 1) (i32.const 128) (i32.const ${path.length}) (i32.const 8) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 64)))
    (call $check (call $write (i32.load (i32.const 64)) (i32.const 48) (i32.const 1) (i32.const 72)))))`;

async function boot(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  const { uid } = await kernel.users.add({ name: 'cone' });
  await kernel.writeFile('/tmp/open.py', PY);
  await kernel.writeFile('/tmp/shared.py', SHARED);
  await kernel.writeFile('/tmp/dropped.py', DROPPED);
  const wabt = await wabtInit();
  const commands = {};
  for (const [name, path] of [
    ['wasistdout', '/dev/stdout'],
    ['wasidevfd', '/dev/fd/1'],
    ['wasiprocfd', '/proc/self/fd/1'],
    ['wasiplain', '/tmp/f'],
  ]) {
    const mod = wabt.parseWat(`${name}.wat`, wasi(path));
    const wasm = new Uint8Array(mod.toBinary({}).buffer);
    mod.destroy();
    await kernel.writeFile(`/node_modules/wasiopen/${name}.wasm`, wasm);
    commands[name] = { wasm: `${name}.wasm` };
  }
  await kernel.writeFile(
    '/node_modules/wasiopen/package.json',
    JSON.stringify({ slicc: { abi: 'wasi', commands } })
  );
  const after = async (command, redirect) => {
    await kernel.writeFile('/tmp/f', OLD);
    const script = `${command} 1${redirect}/tmp/f`;
    const { status, stderr } = await kernel.run(['bash', '-c', script], { cwd: '/tmp' });
    const bytes = new TextDecoder().decode(await kernel.readFile('/tmp/f'));
    return { status, stderr, bytes };
  };
  return { kernel, after, uid };
}

const py = (path, early = '-', where = 'main') => `python3 /tmp/open.py ${path} ${early} ${where}`;

for (const [name, options] of [
  ['the sync host', {}],
  ['the sync host, Emscripten run by the kernel', { emscripten: 'kernel' }],
  ['the async host', { emscripten: 'kernel', blocking: 'async' }],
]) {
  const opts = {
    skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
    timeout: 180_000,
  };

  test(
    `a WASI or WASIX open of /dev/stdout, /dev/fd/1 or /proc/self/fd/1 with O_TRUNC empties the file on stdout and starts at its beginning, on ${name} (#2811)`,
    opts,
    async (t) => {
      const { after } = await boot(t, options);
      const got = {};
      const want = {};
      for (const redirect of ['>>', '<>']) {
        for (const [command, path] of [
          ['wasistdout', '/dev/stdout'],
          ['wasidevfd', '/dev/fd/1'],
          ['wasiprocfd', '/proc/self/fd/1'],
        ]) {
          got[`WASI ${path} ${redirect}`] = await after(command, redirect);
          want[`WASI ${path} ${redirect}`] = { status: 0, stderr: '', bytes: 'new\n' };
          got[`WASIX ${path} ${redirect}`] = await after(py(path), redirect);
          want[`WASIX ${path} ${redirect}`] = { status: 0, stderr: '0 0', bytes: 'new\n' };
        }
        got[`WASIX thread ${redirect}`] = await after(py('/dev/stdout', '-', 'thread'), redirect);
        want[`WASIX thread ${redirect}`] = { status: 0, stderr: '0 0', bytes: 'new\n' };
        got[`early output ${redirect}`] = await after(py('/dev/stdout', 'early'), redirect);
      }
      want['early output >>'] = { status: 0, stderr: '0 0', bytes: 'new\nlate\n' };
      want['early output <>'] = { status: 0, stderr: '0 0', bytes: 'new\n\0\0late\n' };
      assert.deepEqual(got, want);
    }
  );

  test(
    `the same open of the file's own name, of a pipe, and of a file the program opened or removed, on ${name} (#2811)`,
    opts,
    async (t) => {
      const { kernel, after } = await boot(t, options);
      for (const redirect of ['>>', '<>']) {
        assert.deepEqual(await after('wasiplain', redirect), {
          status: 0,
          stderr: '',
          bytes: 'new\n',
        });
        assert.deepEqual(await after(py('/tmp/f'), redirect), {
          status: 0,
          stderr: '0 0',
          bytes: 'new\n',
        });
      }
      const pipe = await kernel.run(['bash', '-c', 'wasistdout | cat'], { cwd: '/tmp' });
      assert.deepEqual(pipe, { status: 0, stdout: 'new\n', stderr: '' });
      const shared = await kernel.run(['python3', '/tmp/shared.py'], { cwd: '/tmp' });
      assert.deepEqual(shared, { status: 0, stdout: '', stderr: "[0, 0, 0] b'new'\n0 False" });
    }
  );

  test(
    `a user who may not write the file on stdout is refused and leaves it alone, on ${name} (#2811)`,
    opts,
    async (t) => {
      const { after, uid } = await boot(t, options);
      for (const redirect of ['>>', '<>'])
        assert.deepEqual(await after(`python3 /tmp/dropped.py ${uid}`, redirect), {
          status: 0,
          stderr: 'EACCES',
          bytes: OLD,
        });
    }
  );
}
