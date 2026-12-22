import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const ROUTES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const opts = (options) => ({
  skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
  timeout: 180_000,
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

async function boot(t, options, packages = []) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  return kernel;
}

async function outputs(kernel, cases, user) {
  const got = {};
  for (const [name, script] of Object.entries(cases)) {
    const cwd = `/tmp/${name.replaceAll(/\W+/g, '-')}`;
    await kernel.run(['bash', '-c', `mkdir ${cwd}; chmod 777 ${cwd}`], { cwd: '/' });
    const r = await kernel.run(['bash', '-c', script], { cwd, ...(user && { user }) });
    got[name] = r.stdout + r.stderr.replaceAll('bash: line 1: ', '');
  }
  return got;
}

const REDIRECTS = {
  pipe: [
    '{ echo one > /proc/self/fd/1; echo two >> /proc/self/fd/1; } | cat',
    '{ echo three > /proc/$BASHPID/fd/1; echo four >> /proc/$BASHPID/fd/1; } | cat',
    '{ exec 7>&1; echo five > /proc/self/fd/7; } | cat',
  ].join('; '),
  FIFO: 'mkfifo p; exec 7<>p; echo hi > /proc/self/fd/7; echo again >> /proc/$$/fd/7; for i in 1 2; do read -t 9 -r x <&7; echo $x; done',
  file: 'echo old > f; exec 7<f; echo add >> /proc/self/fd/7; cat f; echo new > /proc/$$/fd/7; cat f',
  'deleted file':
    'echo old > f; exec 7<>f; rm f; echo add >> /proc/self/fd/7; cat /proc/self/fd/7; echo new > /proc/$$/fd/7; cat /proc/self/fd/7; ls',
  device: 'exec 7>/dev/null; echo hi > /proc/self/fd/7; echo "rc $?"',
  directory:
    'exec 7<.; echo hi > /proc/self/fd/7; echo hi >> /proc/$$/fd/7; echo hi > /proc/self/fd/7/f; cat f',
};

const REDIRECTED = {
  pipe: 'one\ntwo\nthree\nfour\nfive\n',
  FIFO: 'hi\nagain\n',
  file: 'old\nadd\nnew\n',
  'deleted file': 'old\nadd\nnew\n',
  device: 'rc 0\n',
  directory: 'hi\n/proc/self/fd/7: Is a directory\n/proc/PID/fd/7: Is a directory\n',
};

async function screen(kernel, script) {
  let shown = '';
  const dec = new TextDecoder();
  const term = await kernel.openTerminal(['bash', '-c', script], {
    cwd: '/',
    onData: (bytes) => {
      shown += dec.decode(bytes, { stream: true });
    },
  });
  const status = await term.exited;
  return `${shown.replaceAll('\r\n', '\n')}rc ${status}\n`;
}

for (const [name, options] of ROUTES) {
  test(
    `bash redirects to an open descriptor through /proc in ${name} mode (#2774)`,
    opts(options),
    async (t) => {
      const kernel = await boot(t, options);
      const got = await outputs(kernel, REDIRECTS);
      got.directory = got.directory.replace(/\/proc\/\d+\//, '/proc/PID/');
      got.terminal = await screen(
        kernel,
        'echo one > /proc/self/fd/1; echo two >> /proc/self/fd/1; echo three > /proc/$$/fd/2'
      );
      assert.deepEqual(got, { ...REDIRECTED, terminal: 'one\ntwo\nthree\nrc 0\n' });
    }
  );
}

const REFUSED = {
  'no write permission':
    'exec 7</tmp/root-only; echo bad > /proc/self/fd/7; echo bad >> /proc/self/fd/7; cat /tmp/root-only',
  'other names':
    'for p in /proc/nope /proc/self/nope /proc/self/fd/nope /sys/nope; do echo bad > $p; done',
  'a closed descriptor': '{ echo bad > /proc/self/fd/90; } 2>/dev/null || echo refused',
  'an exclusive open of a file':
    'echo old > f; exec 7<f; echo bad | dd conv=excl of=/proc/self/fd/7 status=none; cat f',
};

const REFUSALS = {
  'no write permission':
    'keep\n/proc/self/fd/7: Permission denied\n/proc/self/fd/7: Permission denied\n',
  'other names': ['/proc/nope', '/proc/self/nope', '/proc/self/fd/nope', '/sys/nope']
    .map((path) => `${path}: Read-only file system\n`)
    .join(''),
  'a closed descriptor': 'refused\n',
  'an exclusive open of a file': "old\ndd: failed to open '/proc/self/fd/7': File exists\n",
};

for (const [name, options] of ROUTES) {
  test(
    `a redirect through /proc needs an open descriptor and write permission in ${name} mode (#2774)`,
    opts(options),
    async (t) => {
      const kernel = await boot(t, options);
      await kernel.writeFile('/tmp/root-only', 'keep\n', { mode: 0o644 });
      assert.deepEqual(await outputs(kernel, REFUSED, 'cone'), REFUSALS);
    }
  );
}

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 16) "/proc/self/fd/1")
  (data (i32.const 32) "from wasi\\0a")
  (data (i32.const 48) "\\20\\00\\00\\00\\0a\\00\\00\\00")
  (func $check (param $err i32) (if (local.get $err) (then (call $exit (local.get $err)))))
  (func (export "_start")
    (call $check (call $open (i32.const 3) (i32.const 1) (i32.const 16) (i32.const 15) (i32.const 1) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 64)))
    (call $check (call $write (i32.load (i32.const 64)) (i32.const 48) (i32.const 1) (i32.const 72)))))`;

const WASIX = `import errno, os, threading
def put(fd, who='self', flags=0):
    f = os.open('/proc/%s/fd/%d' % (who, fd), os.O_WRONLY | os.O_CREAT | flags, 0o644)
    os.write(f, b'x')
    os.close(f)
r, w = os.pipe()
put(w)
put(w, os.getpid(), os.O_TRUNC)
t = threading.Thread(target=put, args=(w,))
t.start()
t.join()
assert os.read(r, 9) == b'xxx'
f = os.open('f', os.O_RDWR | os.O_CREAT)
os.write(f, b'old')
put(f, flags=os.O_APPEND)
os.unlink('f')
put(f, flags=os.O_APPEND)
assert os.pread(f, 9, 0) == b'oldxx' and not os.path.exists('f')
try: put(os.open('.', os.O_RDONLY))
except OSError as e: assert e.errno == errno.EISDIR
else: raise AssertionError('wrote to a directory')
put(1)
`;

const JS = `export default async function main(ctx) {
  for (const pid of ['self', ctx.pid])
    for (const append of [false, true]) {
      const f = await ctx.open('/proc/' + pid + '/fd/1', { write: true, create: true, append });
      await ctx.write(f.fd, 'x');
      await f.close();
    }
}`;

for (const [name, options] of [
  ['WASI, WASIX and JS programs open', {}],
  ['WASI and WASIX programs on the async host open', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`${name} a descriptor through /proc with O_CREAT (#2774)`, opts(options), async (t) => {
    const kernel = await boot(t, options, ['wasix-python']);
    const wabt = await wabtInit();
    const mod = wabt.parseWat('procfd.wat', WASI);
    const wasm = new Uint8Array(mod.toBinary({}).buffer);
    mod.destroy();
    await kernel.writeFile('/node_modules/procfd/main.wasm', wasm);
    await kernel.writeFile('/node_modules/procfd/main.mjs', JS);
    const commands = {
      wasiprocfd: { abi: 'wasi', wasm: 'main.wasm' },
      jsprocfd: { abi: 'js', module: 'main.mjs' },
    };
    await kernel.writeFile(
      '/node_modules/procfd/package.json',
      JSON.stringify({ slicc: { commands } })
    );
    await kernel.writeFile('/tmp/procfd.py', WASIX);
    const cases = {
      WASI: 'wasiprocfd | cat',
      WASIX: 'python3 /tmp/procfd.py | cat',
      ...(!options.blocking && { JS: 'jsprocfd | cat' }),
    };
    assert.deepEqual(await outputs(kernel, cases), {
      WASI: 'from wasi\n',
      WASIX: 'x',
      ...(!options.blocking && { JS: 'xxxx' }),
    });
  });
}
