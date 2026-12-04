import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabt from 'wabt';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 300_000 };

async function install(kernel, name, skip) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    if (skip?.test(rel)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function booted(t) {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const sh = (script, env = '') =>
    kernel.run(['bash', '-c', `export PATH=/usr/bin:/bin; ${env}${script}`], { cwd: '/' });
  return { sh, kernel };
}

const py = (lines) =>
  `python3 -c "$(echo ${Buffer.from(['import os, sys', ...lines].join('\n')).toString('base64')} | base64 -d)"`;

const SPAWN_IN_DIR = [
  'import ctypes, os, sys',
  'libc = ctypes.CDLL(None)',
  'actions = ctypes.create_string_buffer(256)',
  'assert libc.posix_spawn_file_actions_init(actions) == 0',
  'libc.posix_spawn_file_actions_addchdir_np.argtypes = [ctypes.c_void_p, ctypes.c_char_p]',
  "assert libc.posix_spawn_file_actions_addchdir_np(actions, b'd') == 0",
  'pid = ctypes.c_int()',
  'args = [os.fsencode(arg) for arg in sys.argv[1:]]',
  'argv = (ctypes.c_char_p * (len(args) + 1))(*args, None)',
  'envp = (ctypes.c_char_p * 1)(None)',
  'assert libc.posix_spawn(ctypes.byref(pid), args[0], actions, None, argv, envp) == 0',
  'assert os.waitpid(pid.value, 0)[1] == 0',
].join('\n');

for (const command of [['/bin/sh', '-c', 'cat marker; /bin/pwd'], ['./tool']]) {
  test(
    `a spawn chdir hands its directory to the child and runs ${command[0]} there when its name is replaced before launch (#1988, #2003)`,
    TIMEOUT,
    async (t) => {
      const { kernel } = await booted(t);
      await kernel.users.add({ name: 'cone' });
      const as = { user: 'cone', cwd: '/home/cone' };
      const shell = (s) => kernel.run(['bash', '-c', s], as);
      const setup =
        "mkdir d && echo held > d/marker && printf '#!/bin/sh\\ncat marker; /bin/pwd\\n' > d/tool && chmod 755 d/tool";
      assert.equal((await shell(setup)).status, 0);
      const paused = Promise.withResolvers();
      const release = Promise.withResolvers();
      let pid;
      setTestSyscallHook(async (call) => {
        if (call.pid !== pid || call.op !== 'proc-spawn') return;
        paused.resolve();
        await release.promise;
      });
      t.after(() => setTestSyscallHook(undefined));
      const child = kernel.run(['python3', '-c', SPAWN_IN_DIR, ...command], {
        ...as,
        onStarted: (p) => {
          pid = p;
        },
      });
      try {
        assert.equal(
          await Promise.race([paused.promise.then(() => true), child.then(() => false)]),
          true
        );
        const moved = await shell('mv d moved && mkdir d && echo replacement > d/marker');
        assert.equal(moved.status, 0, moved.stderr);
      } finally {
        release.resolve();
      }
      assert.deepEqual(await child, { status: 0, stdout: 'held\n/home/cone/moved\n', stderr: '' });
    }
  );
}

test(
  'a child that inherits its cwd follows a rename while its image is being read (#1988 review)',
  TIMEOUT,
  async (t) => {
    const { kernel, sh } = await booted(t);
    const made = await sh('mkdir -p /t/d && echo held > /t/d/marker');
    assert.equal(made.status, 0, made.stderr);
    let dir = kernel.root;
    for (const part of ['node_modules', '@ai-ecoverse', 'wasix-python', 'bin'])
      dir = await dir.getDirectoryHandle(part);
    const image = await dir.getFileHandle('python.wasm');
    const get = image.getFile.bind(image);
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    image.getFile = async () => {
      const f = await get();
      const bytes = f.arrayBuffer.bind(f);
      f.arrayBuffer = async () => {
        delete image.getFile;
        paused.resolve(true);
        await resume.promise;
        return bytes();
      };
      return f;
    };
    const child = sh(
      `cd /t/d && python3 -c 'import os; print(os.getcwd(), open("marker").read().strip())'`
    );
    try {
      assert.equal(await Promise.race([paused.promise, child.then(() => false)]), true);
      const moved = await sh('mv /t/d /t/away && mkdir /t/d && echo replacement > /t/d/marker');
      assert.equal(moved.status, 0, moved.stderr);
    } finally {
      resume.resolve();
    }
    assert.deepEqual(await child, { status: 0, stdout: '/t/away held\n', stderr: '' });
  }
);

test(
  'directory fd operations after unrelated renames need no fd-info lookup (#1988 review)',
  TIMEOUT,
  async (t) => {
    const { kernel, sh } = await booted(t);
    assert.equal((await sh('mkdir /t && mkdir /t/d && touch /t/unrelated')).status, 0);
    let active = false;
    let markers = 0;
    let pid;
    let lookups = 0;
    setTestSyscallHook((call) => {
      if (call.pid !== pid) return;
      if (call.op === 'proc-alarm') {
        markers++;
        active = !active;
      }
      if (active && call.op === 'fd-info') lookups++;
    });
    t.after(() => setTestSyscallHook(undefined));
    const probe = [
      'import os, signal',
      "fd = os.open('/t/d', os.O_RDONLY | os.O_DIRECTORY)",
      'os.fstat(fd)',
      'signal.alarm(0)',
      'for i in range(6):',
      "    os.rename('/t/unrelated', '/t/other')",
      '    os.fstat(fd)',
      "    os.rename('/t/other', '/t/unrelated')",
      '    os.fstat(fd)',
      'signal.alarm(0)',
      'os.close(fd)',
    ].join('\n');
    const r = await kernel.run(['python3', '-c', probe], {
      cwd: '/t',
      onStarted: (n) => {
        pid = n;
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(markers, 2);
    assert.equal(lookups, 0);
  }
);

const fixture = new URL('fixtures/heldcwd/', import.meta.url);

const REPLACEMENTS = [
  ['rm -r d; mv n d', 'mkdir /t/n && touch /t/n/x && rm -r /t/d && mv /t/n /t/d'],
  ['rm -r d; mkdir d', 'rm -r /t/d && mkdir /t/d && touch /t/d/x'],
];

const RENAMED = 'mkdir /t/n && touch /t/n/x && mv /t/d /t/away && mv /t/n /t/d';

const held = (replace) =>
  [
    'rm -rf /t; mkdir -p /t/d /t/s && touch /t/d/old',
    'cd /t/d',
    '{ until [ -e /t/s/go ]; do sleep 0.05; done; echo go; } | heldcwd > /t/s/out &',
    'p=$!',
    'cd /',
    'n=0; until [ -s /t/s/out ] || [ $n -ge 2400 ]; do sleep 0.05; n=$((n+1)); done',
    replace,
    'touch /t/s/go',
    'wait $p',
    'cat /t/s/out',
  ].join('\n');

for (const [name, replace] of REPLACEMENTS) {
  test(
    `a wasip1 program whose cwd is replaced by "${name}" keeps the removed directory: . lists nothing, a relative create and stat are NotFound, and .. still lists the parent (#1164)`,
    TIMEOUT,
    async (t) => {
      const { sh, kernel } = await booted(t);
      for (const file of ['package.json', 'bin/heldcwd.wasm']) {
        await kernel.writeFile(
          `/node_modules/heldcwd/${file}`,
          await readFile(new URL(file, fixture))
        );
      }
      const r = await sh(held(replace));
      assert.equal(
        r.stdout,
        'before [old]\nafter error entity not found\ncreate NotFound\nstat NotFound\nparent [d,s]\n',
        r.stderr
      );
    }
  );
}

test(
  'a wasip1 program whose cwd is renamed by "mv d away; mv n d" follows it to away, as on Linux: . lists it, a relative create lands there, and .. lists the parent (#1988)',
  TIMEOUT,
  async (t) => {
    const { sh, kernel } = await booted(t);
    for (const file of ['package.json', 'bin/heldcwd.wasm']) {
      await kernel.writeFile(
        `/node_modules/heldcwd/${file}`,
        await readFile(new URL(file, fixture))
      );
    }
    const r = await sh(held(RENAMED));
    assert.equal(
      r.stdout,
      'before [old]\nafter [old]\ncreate ok\nstat NotFound\nparent [away,d,s]\n',
      r.stderr
    );
  }
);

test(
  'a wasip1 program making relative lookups in a held cwd with no directory changes asks the kernel nothing about the cwd, and once after one (#1164)',
  TIMEOUT,
  async (t) => {
    const { sh, kernel } = await booted(t);
    for (const file of ['package.json', 'bin/heldcwd.wasm']) {
      await kernel.writeFile(
        `/node_modules/heldcwd/${file}`,
        await readFile(new URL(file, fixture))
      );
    }
    await sh('mkdir -p /t/d && touch /t/d/old');
    const checks = (stderr) =>
      stderr
        .split('\n')
        .filter((l) => /\skernel\.cwd-check$/.test(l))
        .reduce((n, l) => n + Number(l.trim().split(/\s+/)[1]), 0);
    const quiet = await sh(
      'cd /t/d && heldcwd loop 500 < /dev/null',
      'export SLICC_WASI_STATS=1; '
    );
    assert.equal(quiet.stdout, 'looped 500\n', quiet.stderr);
    assert.match(
      quiet.stderr,
      /\s1000\s+\S+\s+wasi\.path_filestat_get$/m,
      'the stats were printed'
    );
    assert.equal(checks(quiet.stderr), 0);
    const moved = await sh(
      'cd /t/d && { until [ -e /tmp/go ]; do sleep 0.05; done; echo; } | heldcwd loop 500 & p=$!; cd /; sleep 0.5; touch /t/d; touch /tmp/go; wait $p',
      'export SLICC_WASI_STATS=1; '
    );
    assert.equal(moved.stdout, 'looped 500\n', moved.stderr);
    assert.equal(checks(moved.stderr), 1);
  }
);

for (const blocking of ['sync', 'async']) {
  test(`Emscripten children and a forked shell use the removed cwd's parent (${blocking}, #2157)`, {
    ...TIMEOUT,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ emscripten: 'kernel', blocking });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    const script = [
      'set -e',
      'mkdir -p /tmp/p/d && echo hi > /tmp/p/f',
      'cd /tmp/p/d && rmdir /tmp/p/d',
      'cat ../f; ls -A ..',
      'mkdir ../m; ln -s f ../l',
      '(cat ../l; echo forked > ../m/by-child; cd ..; /bin/pwd)',
      'cat /tmp/p/m/by-child; readlink /tmp/p/l',
      'rm ../m/by-child; rmdir ../m; ls -A /tmp/p',
      'test ! -e /m && test ! -L /l',
    ].join('\n');
    const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
    assert.deepEqual(r, { status: 0, stdout: 'hi\nf\nhi\n/tmp/p\nforked\nf\nf\nl\n', stderr: '' });
  });
}

for (const user of ['root', 'cone']) {
  for (const removed of [false, true]) {
    test(
      `a forked glue shell inherits the open directory object after ${removed ? 'removal' : 'rename'} (${user}, #2360)`,
      TIMEOUT,
      async (t) => {
        const kernel = await createNodeKernel({ emscripten: 'glue', users: 'enforce' });
        t.after(() => kernel.terminate());
        await kernel.users.add({ name: 'cone' });
        for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
        const script = [
          'set -e',
          'mkdir original',
          'exec 8<original 9<&8',
          removed ? 'rmdir original' : 'mv original renamed',
          'mkdir original; : >original/replacement-marker',
          removed
            ? 'test -d /dev/fd/8 && test -d /dev/fd/9 || exit 31'
            : 'test /dev/fd/8 -ef renamed && test /dev/fd/9 -ef renamed || exit 31',
          'printf "parent\\n"',
          removed
            ? '(exec 8<&-; test -d /dev/fd/9 && test ! /dev/fd/9 -ef original && test ! -e /dev/fd/9/replacement-marker || exit 32; printf "inherited\\n")'
            : '(exec 8<&-; test /dev/fd/9 -ef renamed && test ! /dev/fd/9 -ef original || exit 32; printf "inherited\\n")',
          'test -d /dev/fd/8',
        ].join('\n');
        const r = await kernel.run(['bash', '-c', script], { user, cwd: '/tmp' });
        assert.deepEqual(r, { status: 0, stdout: 'parent\ninherited\n', stderr: '' });
      }
    );
  }
}

test(
  'glue fork preserves the fixed namespace roots but not an unheld writable directory (#2360)',
  TIMEOUT,
  async (t) => {
    const k = await createNodeKernel({ emscripten: 'glue', users: 'enforce' });
    t.after(() => k.terminate());
    await k.users.add({ name: 'cone' });
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(k, name);
    const opts = { cwd: '/tmp', user: 'cone' };
    let forks = 0;
    setTestSyscallHook(({ op }) => {
      if (op === 'proc-fork') forks++;
    });
    t.after(() => setTestSyscallHook(undefined));
    for (const path of ['/', '/dev', '/proc', '/sys']) {
      forks = 0;
      const r = await k.run(
        [
          'bash',
          '-c',
          'set -e; exec 3<"$1"; (test /dev/fd/3 -ef "$1" && printf "inherited\\n"); test -d /dev/fd/3',
          'bash',
          path,
        ],
        opts
      );
      assert.deepEqual(r, { status: 0, stdout: 'inherited\n', stderr: '' }, path);
      assert.equal(forks, 1, `kernel fork with ${path}`);
    }
    forks = 0;
    const refused = await k.run(
      ['bash', '-c', 'set -e; exec 3</dev/shm; (printf "inherited\\n"); test -d /dev/fd/3'],
      opts
    );
    assert.equal(forks, 0, 'unheld /dev/shm must not be passed by name to a kernel child');
    assert.deepEqual(refused, { status: 0, stdout: 'inherited\n', stderr: '' });
  }
);

for (const [emscripten, blocking, user] of [
  ['glue', 'sync', 'root'],
  ['glue', 'sync', 'cone'],
  ['kernel', 'sync', 'cone'],
  ['kernel', 'async', 'cone'],
]) {
  test(`spawn and exec preserve a removed directory on stdio (${emscripten}, ${blocking}, ${user}, #2370)`, {
    ...TIMEOUT,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ emscripten, blocking, users: 'enforce' });
    t.after(() => kernel.terminate());
    await kernel.users.add({ name: 'cone' });
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    const opts = { cwd: '/tmp', user };
    const check =
      'for n in 0 1 2 80; do test -d /dev/fd/$n && ! test /dev/fd/$n -ef d || exit 41; done';
    const script = [
      'set -e; mkdir d; exec 0<d 80<&0',
      'rmdir d; mkdir d',
      `/bin/bash -c '${check}' 1<&0 2<&0`,
      'printf "spawned\\n"',
      `exec /bin/bash -c '${check}' 1<&0 2<&0`,
    ].join('\n');
    assert.deepEqual(await kernel.run(['bash', '-c', script], opts), {
      status: 0,
      stdout: 'spawned\n',
      stderr: '',
    });
  });
}

for (const blocking of ['sync', 'async']) {
  test(`WASIX directory inheritance uses the fd and filters close-on-exec (${blocking}, #2370)`, {
    ...TIMEOUT,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const k = await createNodeKernel({ blocking, users: 'enforce' });
    t.after(() => k.terminate());
    await k.users.add({ name: 'cone' });
    await install(k, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    const mod = (await wabt()).parseWat(
      'dir-stat.wat',
      `(module
      (import "wasi_snapshot_preview1" "fd_filestat_get" (func $stat (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (func $dir (param $fd i32) (param $p i32)
        (if (call $stat (local.get $fd) (local.get $p)) (then (call $exit (i32.const 21))))
        (if (i32.ne (i32.load8_u offset=16 (local.get $p)) (i32.const 3)) (then (call $exit (i32.const 22))))
        (if (i64.ne (i64.load offset=24 (local.get $p)) (i64.const 0)) (then (call $exit (i32.const 23)))))
      (func (export "_start")
        (call $dir (i32.const 0) (i32.const 0)) (call $dir (i32.const 80) (i32.const 64))
        (if (i64.ne (i64.load (i32.const 8)) (i64.load (i32.const 72))) (then (call $exit (i32.const 24))))
        (if (i32.ne (call $stat (i32.const 2) (i32.const 0)) (i32.const 8)) (then (call $exit (i32.const 26))))
        (if (i32.ne (call $stat (i32.const 81) (i32.const 0)) (i32.const 8)) (then (call $exit (i32.const 25))))))`
    );
    await k.writeFile('/tmp/dir-stat.wasm', mod.toBinary({}).buffer, { mode: 0o755 });
    mod.destroy();
    const parent = `import os
os.mkdir('d'); d=os.open('d',os.O_RDONLY|os.O_DIRECTORY)
for fd in (0,2,80,81): os.dup2(d,fd)
os.close(d); os.set_inheritable(81,False); os.set_inheritable(2,False)
os.rmdir('d'); os.mkdir('d')
prog='/tmp/dir-stat.wasm'; args=[prog]
pid=os.posix_spawn(prog,args,os.environ); rc=os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]); assert rc==0,rc
print('spawned',flush=True); os.execve(prog,args,os.environ)`;
    const r = await k.run(['python3', '-c', parent], { cwd: '/tmp', user: 'cone' });
    assert.deepEqual(r, { status: 0, stdout: 'spawned\n', stderr: '' });
  });
}

test(
  'a JS child can pass its inherited directory fd to a glue child after a rename (#2370)',
  TIMEOUT,
  async (t) => {
    const k = await createNodeKernel({ users: 'enforce' });
    t.after(() => k.terminate());
    await k.users.add({ name: 'cone' });
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(k, name);
    await k.writeFile(
      '/node_modules/dirrelay/package.json',
      JSON.stringify({
        name: 'dirrelay',
        slicc: { commands: { dirrelay: { abi: 'js', module: 'relay.mjs' } } },
      })
    );
    await k.writeFile(
      '/node_modules/dirrelay/relay.mjs',
      `export default async function main(ctx) {
    if ((await ctx.fdStatus(0)).type !== 'directory') throw Error('expected directory stdin');
    const argv = ['bash','-c','test /dev/fd/0 -ef moved && test /dev/fd/80 -ef moved && ! test /dev/fd/80 -ef d'];
    for (const child of [await ctx.spawn({argv,fds:{80:0}}),ctx.sync.spawn({argv,fds:{80:0}})]) {
      if ((await child.wait()).status !== 0) throw Error('changed directory');
    }
  }`
    );
    const r = await k.run(
      ['bash', '-c', 'set -e; mkdir d; exec 0<d; mv d moved; mkdir d; dirrelay'],
      { cwd: '/tmp', user: 'cone' }
    );
    assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
  }
);

test(
  'a spawned glue child accepts fixed root directories but not an unheld directory (#2370)',
  TIMEOUT,
  async (t) => {
    const k = await createNodeKernel({ emscripten: 'glue', users: 'enforce' });
    t.after(() => k.terminate());
    await k.users.add({ name: 'cone' });
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(k, name);
    await install(k, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    const opts = { cwd: '/tmp', user: 'cone' };
    const check = 'test /dev/fd/0 -ef "$1" && test /dev/fd/80 -ef "$1"';
    const script = `set -e; for p in / /dev /proc /sys; do exec 80<"$p"; /bin/bash -c '${check}' child "$p" <&80; done`;
    assert.deepEqual(await k.run(['bash', '-c', script], opts), {
      status: 0,
      stdout: '',
      stderr: '',
    });
    const probe = `import errno,os
fd=os.open('/dev/shm',os.O_RDONLY|os.O_DIRECTORY)
try: os.posix_spawn('/bin/true',['true'],os.environ,file_actions=[(os.POSIX_SPAWN_DUP2,fd,0)])
except OSError as e: assert e.errno==errno.ENOTSUP,e
else: raise AssertionError('passed an unheld directory')`;
    assert.deepEqual(await k.run(['python3', '-c', probe], opts), {
      status: 0,
      stdout: '',
      stderr: '',
    });
  }
);

test(
  'a forked glue shell can pass its restored directory as stdin to a new process (#2360)',
  TIMEOUT,
  async (t) => {
    const k = await createNodeKernel({ emscripten: 'glue', users: 'enforce' });
    t.after(() => k.terminate());
    await k.users.add({ name: 'cone' });
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(k, name);
    const script =
      'set -e; mkdir sample; exec 0<sample; mv sample renamed; (exec /bin/test /dev/fd/0 -ef renamed); test -d /dev/fd/0';
    const r = await k.run(['bash', '-c', script], { cwd: '/tmp', user: 'cone' });
    assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
  }
);

test(
  'a forked glue shell can physically cd to the parent of its removed cwd (#2196)',
  TIMEOUT,
  async (t) => {
    const kernel = await createNodeKernel({ emscripten: 'glue' });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    const script = [
      'set -e',
      'mkdir -p /tmp/p/d && cd /tmp/p/d',
      'rmdir /tmp/p/d',
      '(cd -P .. && pwd -P && /bin/pwd)',
      'mv /tmp/p /tmp/moved && mkdir -p /tmp/p/d',
      '(cd -P .. && test . -ef /tmp/moved && /bin/pwd -P)',
    ].join('\n');
    const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
    assert.deepEqual(r, {
      status: 0,
      stdout: '/tmp/p\n/tmp/p\n/tmp/moved\n',
      stderr: '',
    });
  }
);

for (const [emscripten, blocking] of [
  ['glue', 'sync'],
  ['kernel', 'sync'],
  ['kernel', 'async'],
]) {
  const options = {
    ...TIMEOUT,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  };
  test(
    `spawn and exec inherit the removed cwd and ignore a symlink at its parent's old name (${emscripten}, ${blocking}, #2258)`,
    options,
    async (t) => {
      const kernel = await createNodeKernel({ emscripten, blocking });
      t.after(() => kernel.terminate());
      for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
      const r = await kernel.run(
        [
          'bash',
          '-c',
          [
            'set -e',
            'mkdir -p /tmp/p/d /tmp/other && cd /tmp/p/d',
            'rmdir /tmp/p/d && mv /tmp/p /tmp/moved && ln -s /tmp/other /tmp/p',
            `bash -c 'cd -P .. && /bin/pwd -P'`,
            `exec bash -c 'cd -P .. && /bin/pwd -P'`,
          ].join('\n'),
        ],
        { cwd: '/' }
      );
      assert.deepEqual([r.status, r.stdout], [0, '/tmp/moved\n/tmp/moved\n'], r.stderr);
      assert.doesNotMatch(r.stderr, /cannot chdir to/);
    }
  );

  test(
    `cd to a retained parent checks the two directories' search permission, not their ancestors (${emscripten}, ${blocking}, #2258)`,
    options,
    async (t) => {
      const kernel = await createNodeKernel({ emscripten, blocking, users: 'enforce' });
      t.after(() => kernel.terminate());
      for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
      await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
      await kernel.users.add({ name: 'cone' });
      const program = [
        'import os',
        'os.makedirs("/tmp/top/p/d"); os.chdir("/tmp/top/p/d")',
        'fd=os.open(".",os.O_RDONLY|os.O_DIRECTORY)',
        'os.rmdir("/tmp/top/p/d")',
        'def up():',
        ' pid=os.posix_spawn("/bin/bash",["bash","-c","cd -P .."],dict(os.environ))',
        ' return os.waitstatus_to_exitcode(os.waitpid(pid,0)[1])',
        'os.fchmod(fd,0o600); print(up(),flush=True)',
        'os.fchmod(fd,0o700); os.chmod("/tmp/top/p",0o600); print(up(),flush=True)',
        'os.chmod("/tmp/top/p",0o700); os.chmod("/tmp/top",0o600); print(up(),flush=True)',
      ].join('\n');
      const r = await kernel.run(['python3', '-c', program], { cwd: '/tmp', user: 'cone' });
      assert.deepEqual([r.status, r.stdout], [0, '1\n1\n0\n'], r.stderr);
      assert.equal((r.stderr.match(/cd: \.\.: Permission denied/g) ?? []).length, 2, r.stderr);
    }
  );

  test(
    `physical cd from a removed directory can enter its removed parent, then its live grandparent (${emscripten}, ${blocking}, #2258)`,
    options,
    async (t) => {
      const kernel = await createNodeKernel({ emscripten, blocking, users: 'enforce' });
      t.after(() => kernel.terminate());
      for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
      await kernel.users.add({ name: 'cone' });
      const r = await kernel.run(
        [
          'bash',
          '-c',
          [
            'set -e',
            'mkdir -p /tmp/g/p/d && cd /tmp/g/p/d',
            'rmdir /tmp/g/p/d /tmp/g/p',
            'cd -P .. && cd -P .. && /bin/pwd -P',
          ].join('\n'),
        ],
        { cwd: '/tmp', user: 'cone' }
      );
      assert.deepEqual([r.status, r.stdout], [0, '/tmp/g\n'], r.stderr);
      assert.doesNotMatch(r.stderr, /cannot chdir to/);
    }
  );
}

for (const blocking of ['sync', 'async']) {
  test(`WASIX chdir to the parent after rename refreshes the cwd only once (${blocking}, #2317)`, {
    ...TIMEOUT,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ blocking, users: 'enforce' });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    await kernel.users.add({ name: 'cone' });
    let armed = false,
      checks = 0;
    setTestSyscallHook(({ op }) => {
      if (op === 'proc-alarm') armed = !armed;
      else if (armed && op === 'cwd-check') checks++;
    });
    t.after(() => setTestSyscallHook(undefined));
    const src = [
      'import ctypes,os,signal',
      'cd=ctypes.CDLL(None).__wasi_chdir',
      'os.makedirs("/tmp/p/d")',
      'assert cd(b"/tmp/p/d",8)==0',
      'os.rename("/tmp/p","/tmp/moved")',
      'signal.alarm(0)',
      'assert cd(b"..",2)==0',
      'signal.alarm(0)',
      'print(os.getcwd())',
    ].join('\n');
    const r = await kernel.run(['python3', '-c', src], { cwd: '/tmp', user: 'cone' });
    assert.deepEqual(r, { status: 0, stdout: '/tmp/moved\n', stderr: '' });
    assert.equal(checks, 1);
  });

  for (const viaFd of [false, true]) {
    test(`WASIX enters deleted parents by identity after ${viaFd ? 'fchdir' : 'chdir'} (${blocking}, #2288)`, {
      ...TIMEOUT,
      skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
    }, async (t) => {
      const kernel = await createNodeKernel({ blocking, users: 'enforce' });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
      await kernel.users.add({ name: 'cone' });
      const src = [
        'import ctypes,os',
        'libc=ctypes.CDLL(None)',
        'chdir=libc.__wasi_chdir',
        'chdir.argtypes=[ctypes.c_char_p,ctypes.c_size_t]',
        'def cd(path):',
        ' rc=chdir(path,len(path))',
        ' assert rc==0, (path,rc)',
        'os.makedirs("/tmp/g/p/d")',
        ...(viaFd
          ? ['fd=os.open("/tmp/g/p/d",os.O_RDONLY|os.O_DIRECTORY)']
          : ['cd(b"/tmp/g/p/d")']),
        'os.rmdir("/tmp/g/p/d")',
        'os.rmdir("/tmp/g/p")',
        'os.rename("/tmp/g","/tmp/real")',
        'os.makedirs("/tmp/g/p/d")',
        ...(viaFd ? ['cd(f"/proc/self/fd/{fd}".encode())', 'os.close(fd)'] : []),
        'cd(b"./..//.")',
        'try: os.getcwd()',
        'except FileNotFoundError: pass',
        'else: raise AssertionError("getcwd named a removed parent")',
        'cd(b"..")',
        'print(os.getcwd())',
      ].join('\n');
      const r = await kernel.run(['python3', '-c', src], { cwd: '/tmp', user: 'cone' });
      assert.deepEqual(r, { status: 0, stdout: '/tmp/real\n', stderr: '' });
    });
  }
}

const SHELL = (replace) =>
  [
    'rm -rf /t; mkdir -p /t/d && cd /t/d',
    replace,
    'ls; echo "ls=$?"',
    'echo *',
    'touch made; echo "touch=$?"',
    '(echo sub *)',
    'bash -c \'pwd\' 2>/dev/null; echo "pwd=$?"',
    'cd .. && ls d',
  ].join('\n');

for (const [name, replace] of REPLACEMENTS) {
  test(
    `bash, its children and a subshell in a cwd replaced by "${name}" keep the removed directory: ls fails, a glob matches nothing, a create is ENOENT, and cd .. reaches the new one (#1164)`,
    TIMEOUT,
    async (t) => {
      const { sh } = await booted(t);
      const r = await sh(SHELL(replace));
      assert.equal(r.stdout, 'ls=2\n*\ntouch=1\nsub *\npwd=1\nx\n', r.stderr);
      assert.match(r.stderr, /ls: cannot open directory '\.': No such file or directory/);
    }
  );
}

test(
  'bash, its children and a subshell in a cwd renamed by "mv d away; mv n d" follow it to away, as on Linux: ls and a glob see it, a create lands there, pwd is /t/away, and cd .. still reaches the new d (#1988)',
  TIMEOUT,
  async (t) => {
    const { sh } = await booted(t);
    const r = await sh(SHELL(RENAMED));
    assert.equal(r.stdout, 'ls=0\n*\ntouch=0\nsub made\n/t/away\npwd=0\nx\n', r.stderr);
  }
);

test(
  'JS parent operands follow the verified parent after its rename and cwd removal',
  TIMEOUT,
  async (t) => {
    const { kernel } = await booted(t);
    await kernel.writeFile(
      '/node_modules/jsparent/package.json',
      JSON.stringify({
        name: 'jsparent',
        slicc: { commands: { jsparent: { abi: 'js', module: 'main.mjs' } } },
      })
    );
    await kernel.writeFile(
      '/node_modules/jsparent/main.mjs',
      `export default async function main(ctx) {
    await ctx.fs.rename('/tmp/start','/tmp/moved');
    await ctx.fs.rm('/tmp/moved/cwd');
    await ctx.write(1, String((await ctx.fs.stat('./../marker')).size) + ':' + ctx.sync.fs.stat('../marker').size);
    return 0;
  }`
    );
    await kernel.writeFile('/tmp/start/marker', 'abc');
    assert.equal((await kernel.run(['mkdir', '/tmp/start/cwd'], { cwd: '/' })).status, 0);
    const r = await kernel.run(['jsparent'], { cwd: '/tmp/start/cwd' });
    assert.deepEqual([r.status, r.stdout], [0, '3:3'], r.stderr);
  }
);

const JSPROG = `export default async function main(ctx) {
  const dec = new TextDecoder();
  const tried = async (f) => {
    try {
      return JSON.stringify(await f());
    } catch (err) {
      return err.code ?? String(err);
    }
  };
  const out = [];
  out.push('before ' + (await tried(async () => (await ctx.fs.readdir('.')).sort())));
  await ctx.fs.writeFile('/t/s/ready', '');
  while ((await ctx.read(0, 1)).length > 0);
  out.push('after ' + (await tried(async () => (await ctx.fs.readdir('.')).sort())));
  out.push('write ' + (await tried(() => ctx.fs.writeFile('made', 'x'))));
  out.push('parent ' + (await tried(async () => (await ctx.fs.readdir('../d')).sort())));
  await ctx.write(1, out.join('\\n') + '\\n');
  return 0;
}
`;

test(
  'a JS program whose cwd is replaced keeps the removed directory: readdir and a relative write are ENOENT, and ../d reaches the new one (#1164); one whose cwd is renamed away follows it (#1988)',
  TIMEOUT,
  async (t) => {
    const { sh, kernel } = await booted(t);
    await kernel.writeFile(
      '/node_modules/jsheld/package.json',
      JSON.stringify({
        name: 'jsheld',
        slicc: { commands: { jsheld: { abi: 'js', module: 'main.mjs' } } },
      })
    );
    await kernel.writeFile('/node_modules/jsheld/main.mjs', JSPROG);
    const r = await sh(
      [
        'rm -rf /t; mkdir -p /t/d /t/s && touch /t/d/old',
        'cd /t/d',
        '{ until [ -e /t/s/go ]; do sleep 0.05; done; } | jsheld > /t/s/out &',
        'p=$!',
        'cd /',
        'n=0; until [ -e /t/s/ready ] || [ $n -ge 2400 ]; do sleep 0.05; n=$((n+1)); done',
        'rm -r /t/d && mkdir /t/d && touch /t/d/x && touch /t/s/go',
        'wait $p',
        'cat /t/s/out',
      ].join('\n')
    );
    assert.equal(r.stdout, 'before ["old"]\nafter ENOENT\nwrite ENOENT\nparent ["x"]\n', r.stderr);
    const moved = await sh(
      [
        'rm -rf /t; mkdir -p /t/d /t/s && touch /t/d/old',
        'cd /t/d',
        '{ until [ -e /t/s/go ]; do sleep 0.05; done; } | jsheld > /t/s/out &',
        'p=$!',
        'cd /',
        'n=0; until [ -e /t/s/ready ] || [ $n -ge 2400 ]; do sleep 0.05; n=$((n+1)); done',
        `${RENAMED} && touch /t/s/go`,
        'wait $p',
        'cat /t/s/out',
        'ls /t/away',
      ].join('\n')
    );
    assert.equal(
      moved.stdout,
      'before ["old"]\nafter ["old"]\nwrite undefined\nparent ["x"]\nmade\nold\n',
      moved.stderr
    );
  }
);

test(
  'bash making relative lookups in a held cwd with no directory changes asks the kernel nothing about the cwd, and once after a change at it (#1164)',
  TIMEOUT,
  async (t) => {
    const { sh } = await booted(t);
    const checks = async () => Number((await sh('cat /proc/sys/kernel/slicc_cwd_checks')).stdout);
    await sh('mkdir -p /t/d && touch /t/d/old');
    const before = await checks();
    const quiet = await sh('cd /t/d && for i in {1..300}; do test -e old; done; echo ok');
    assert.equal(quiet.stdout, 'ok\n', quiet.stderr);
    assert.equal((await checks()) - before, 0);
    const middle = await checks();
    const moved = await sh(
      'cd /t/d && for i in {1..100}; do test -e old; done; (cd / && touch /t/d); for i in {1..100}; do test -e old; done; echo ok'
    );
    assert.equal(moved.stdout, 'ok\n', moved.stderr);
    assert.equal((await checks()) - middle, 1);
  }
);

test(
  'the slicc_fs path_mkfifo and path_copy_file of a wasip1 program, called with AT_FDCWD, are ENOENT in a cwd replaced by rm -r d; mv n d, and work in a live one (#1208)',
  TIMEOUT,
  async (t) => {
    const { sh, kernel } = await booted(t);
    for (const file of ['package.json', 'bin/heldcwd.wasm']) {
      await kernel.writeFile(
        `/node_modules/heldcwd/${file}`,
        await readFile(new URL(file, fixture))
      );
    }
    const at = (replace) =>
      [
        'rm -rf /t; mkdir -p /t/d /t/s && touch /t/d/old',
        'cd /t/d',
        '{ until [ -e /t/s/go ]; do sleep 0.05; done; echo; } | heldcwd at > /t/s/out &',
        'p=$!',
        'cd /',
        'n=0; until [ -s /t/s/out ] || [ $n -ge 2400 ]; do sleep 0.05; n=$((n+1)); done',
        replace,
        'touch /t/s/go',
        'wait $p',
        'cat /t/s/out',
        'ls /t/d',
      ].join('\n');
    const live = await sh(at(':'));
    assert.equal(live.stdout, 'ready\nmkfifo 0 copy 0\ncopied\nold\npipe\n', live.stderr);
    const gone = await sh(at('mkdir /t/n && touch /t/n/old && rm -r /t/d && mv /t/n /t/d'));
    assert.equal(gone.stdout, 'ready\nmkfifo 44 copy 44\nold\n', gone.stderr);
  }
);

const cwdfd = new URL('fixtures/cwdfd/', import.meta.url);

const heldWasix = (command, replace) =>
  [
    'rm -rf /t; mkdir -p /t/d /t/s && touch /t/d/old',
    'cd /t/d',
    `{ until [ -e /t/s/go ]; do sleep 0.05; done; echo go; } | ${command} > /t/s/out &`,
    'p=$!',
    'cd /',
    'n=0; until [ -s /t/s/out ] || [ $n -ge 2400 ]; do sleep 0.05; n=$((n+1)); done',
    replace,
    'touch /t/s/go',
    'wait $p',
    'cat /t/s/out',
  ].join('\n');

for (const [name, replace] of REPLACEMENTS) {
  test(
    `a WASIX program built on wasix-sysroot -41 whose cwd is replaced by "${name}" keeps the removed directory: listing ., a relative create and a stat are ENOENT, getcwd is ENOENT, and chdir("..") reaches the parent; an older libc keeps getcwd's path (#1227)`,
    TIMEOUT,
    async (t) => {
      const { sh, kernel } = await booted(t);
      for (const file of ['package.json', 'bin/cwdfd.wasm', 'bin/cwdfd-old.wasm']) {
        await kernel.writeFile(`/node_modules/cwdfd/${file}`, await readFile(new URL(file, cwdfd)));
      }
      const r = await sh(heldWasix('cwdfd', replace));
      assert.equal(
        r.stdout,
        'before [old]\ngetcwd /t/d\nafter error No such file or directory\ncreate ENOENT\nstat ENOENT\ngetcwd ENOENT\nchdir ok\nthen /t\nparent [d,s]\n',
        r.stderr
      );
      const old = await sh(heldWasix('cwdfd-old', replace));
      assert.match(old.stdout, /\ngetcwd \/t\/d\nchdir ok\nthen \/t\n/, old.stderr);
    }
  );
}

test(
  'a WASIX program built on wasix-sysroot -41 whose cwd is renamed by "mv d away; mv n d" follows it to away, as on Linux: listing . and a relative create work there, getcwd is /t/away, and chdir("..") reaches the parent, with an older libc too (#1988)',
  TIMEOUT,
  async (t) => {
    const { sh, kernel } = await booted(t);
    for (const file of ['package.json', 'bin/cwdfd.wasm', 'bin/cwdfd-old.wasm']) {
      await kernel.writeFile(`/node_modules/cwdfd/${file}`, await readFile(new URL(file, cwdfd)));
    }
    const followed =
      'before [old]\ngetcwd /t/d\nafter [old]\ncreate ok\nstat ENOENT\ngetcwd /t/away\nchdir ok\nthen /t\nparent [away,d,s]\n';
    for (const command of ['cwdfd', 'cwdfd-old']) {
      const r = await sh(heldWasix(command, RENAMED));
      assert.equal(r.stdout, followed, `${command}: ${r.stderr}`);
    }
  }
);

const RELINKED = [
  'import ctypes, errno, os',
  'def t(label, fn):',
  '    try:',
  '        print(label, fn(), flush=True)',
  '    except OSError as e:',
  '        print(label, errno.errorcode.get(e.errno, e.errno), flush=True)',
  'def read(p):',
  '    with open(p) as f:',
  '        return f.read().strip()',
  'def check(tag):',
  "    t(tag + ' dlopen', lambda: ctypes.c_int.in_dll(ctypes.CDLL('../side-' + tag + '.so'), 'side_count').value)",
  "    t(tag + ' getcwd', os.getcwd)",
  "    t(tag + ' x', lambda: read('x'))",
  "    t(tag + ' ../m', lambda: read('../m'))",
  "    t(tag + ' listdir', lambda: sorted(os.listdir('.')))",
  "os.chdir('/w/d')",
  "os.rename('/w/d', '/w/held')",
  "os.symlink('/v/sub', '/w/d')",
  "check('own')",
  "os.chdir('/w/e')",
  "pid = os.posix_spawn('/bin/sh', ['sh', '-c', 'mv /w/e /w/away && ln -s /v/sub /w/e'], dict(os.environ))",
  'os.waitpid(pid, 0)',
  "check('other')",
].join('\n');

const SETUP =
  'rm -rf /w /v; mkdir -p /w/d /w/e /v/sub && echo held-x > /w/d/x && echo held-x > /w/e/x && echo w-m > /w/m && echo v-m > /v/m && echo v-x > /v/sub/x';

test(
  'WASIX chdir through a directory fd takes the held directory even if it moves during the handoff',
  TIMEOUT,
  async (t) => {
    const { kernel } = await booted(t);
    const cwd = '/tmp';
    const shell = (s) => kernel.run(['bash', '-c', s], { cwd });
    assert.equal((await shell('mkdir before')).status, 0);
    let pid;
    let moved = false;
    setTestSyscallHook(async (call) => {
      if (call.pid !== pid || call.op !== 'cwd-chdir' || moved) return;
      moved = true;
      const result = await shell('mv before after');
      assert.equal(result.status, 0, result.stderr);
    });
    t.after(() => setTestSyscallHook(undefined));
    const probe = [
      'import os, ctypes',
      "fd = os.open('before', os.O_DIRECTORY | os.O_RDONLY)",
      "name = f'/proc/self/fd/{fd}'.encode()",
      'fn = ctypes.CDLL(None).__wasi_chdir',
      'fn.argtypes = [ctypes.c_char_p, ctypes.c_size_t]',
      'print(fn(name, len(name)), os.getcwd())',
    ].join('\n');
    const r = await kernel.run(['python3', '-c', probe], {
      cwd,
      onStarted: (p) => {
        pid = p;
      },
    });
    assert.equal(moved, true);
    assert.deepEqual(r, { status: 0, stdout: '0 /tmp/after\n', stderr: '' });
  }
);

for (const users of ['off', 'enforce']) {
  test(
    `a removed WASIX directory fd retains its stat but readdir fails with ENOENT, users ${users}`,
    TIMEOUT,
    async (t) => {
      const kernel = await createNodeKernel({ users });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
      const probe = [
        'import errno, os, stat',
        "os.mkdir('held')",
        "fd = os.open('held', os.O_DIRECTORY | os.O_RDONLY)",
        'dup = os.dup(fd)',
        "other = os.open('held', os.O_RDONLY | os.O_DIRECTORY)",
        'old = os.fstat(fd).st_ino',
        "os.rmdir('held')",
        "os.mkdir('held')",
        "open('held/new', 'w').close()",
        "a = f'/proc/self/fd/{fd}'",
        "print('stat', os.fstat(fd).st_ino == old, os.fstat(fd).st_nlink, os.stat(a + '/').st_ino == old, flush=True)",
        "try: print('list', os.listdir(dup),flush=True)",
        "except OSError as e: print('list',errno.errorcode[e.errno],flush=True)",
        "try: os.open('child', os.O_CREAT | os.O_WRONLY, dir_fd=fd)",
        "except OSError as e: print('open', errno.errorcode[e.errno], flush=True)",
        'os.fchmod(dup, 0o701)',
        'os.utime(fd, ns=(3000000000, 4000000000))',
        "print('meta', oct(stat.S_IMODE(os.fstat(other).st_mode)), os.fstat(dup).st_mtime_ns, flush=True)",
        "print('new', sorted(os.listdir('held')), stat.S_IMODE(os.stat('held').st_mode) != 0o701, flush=True)",
        "os.rename('held','replacement')",
        "print('link', os.readlink(a).endswith('/held (deleted)'), flush=True)",
      ].join('\n');
      if (users === 'enforce') await kernel.users.add({ name: 'cone' });
      const opts = users === 'off' ? { cwd: '/tmp' } : { cwd: '/home/cone', user: 'cone' };
      const r = await kernel.run(['python3', '-c', probe], opts);
      assert.deepEqual(r, {
        status: 0,
        stdout:
          "stat True 0 True\nlist ENOENT\nopen ENOENT\nmeta 0o701 4000000000\nnew ['new'] True\nlink True\n",
        stderr: '',
      });
    }
  );
}

test(
  'the proc cwd link names the working directory by identity while live, renamed, and removed',
  TIMEOUT,
  async (t) => {
    const { kernel } = await booted(t);
    const probe = [
      'import os, stat',
      "os.mkdir('start')",
      "os.chdir('start')",
      "own='/proc/self/cwd'",
      "pid=f'/proc/{os.getpid()}/cwd'",
      'print(stat.S_ISLNK(os.lstat(own).st_mode), os.readlink(own), os.readlink(pid))',
      "open('inside','w').close()",
      "print(os.path.samefile(own + '/inside', 'inside'))",
      "program = '/proc/self/cwd/../../bin/true'",
      'p=os.posix_spawn(program,[program],os.environ)',
      "print('exec',os.waitstatus_to_exitcode(os.waitpid(p,0)[1]))",
      "os.rename('../start','../moved')",
      "print(os.readlink(own), os.path.samefile(own, '.'))",
      "os.unlink('inside')",
      "os.rmdir('../moved')",
      "os.mkdir('/tmp/moved')",
      'print(os.readlink(own), os.stat(own).st_nlink)',
    ].join('\n');
    const r = await kernel.run(['python3', '-c', probe], { cwd: '/tmp' });
    assert.deepEqual(r, {
      status: 0,
      stdout: 'True /tmp/start /tmp/start\nTrue\nexec 0\n/tmp/moved True\n/tmp/moved (deleted) 0\n',
      stderr: '',
    });
  }
);

test(
  'relative directory-fd and proc cwd lookups start at the held directory below an unsearchable parent',
  TIMEOUT,
  async (t) => {
    const { kernel } = await booted(t);
    await kernel.users.add({ name: 'cone' });
    const code = [
      'import errno,os',
      "os.makedirs('parent/base')",
      "open('parent/base/inside','w').write('held')",
      "base=os.open('parent/base',os.O_RDONLY | os.O_DIRECTORY)",
      "os.chdir('parent/base')",
      "os.chmod('/home/cone/parent',0o600)",
      'def read(name,fd=None):',
      '    try:',
      '        f=os.open(name,os.O_RDONLY,dir_fd=fd); print(os.read(f,16).decode()); os.close(f)',
      '    except OSError as e: print(errno.errorcode[e.errno])',
      "read('inside',base)",
      "read('/proc/self/cwd/inside')",
      "read(f'/proc/{os.getpid()}/cwd/inside')",
      "read('/home/cone/parent/base/inside')",
      "read('../base/inside',base)",
    ].join('\n');
    const r = await kernel.run(['python3', '-c', code], { user: 'cone', cwd: '/home/cone' });
    assert.deepEqual(r, { status: 0, stdout: 'held\nheld\nheld\nEACCES\nEACCES\n', stderr: '' });
  }
);

test(
  'fchmod on a held directory during an ancestor rename never retires the live descriptor',
  TIMEOUT,
  async (t) => {
    const meta = new MemoryMeta();
    const kernel = await createNodeKernel({ users: 'off', meta });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    const entered = Promise.withResolvers(),
      resume = Promise.withResolvers(),
      attempt = Promise.withResolvers();
    const move = meta.move.bind(meta);
    let armed = true;
    meta.move = async (from, to, ...args) => {
      if (armed && from === '/tmp/w' && to === '/tmp/e') {
        armed = false;
        entered.resolve();
        await resume.promise;
      }
      return move(from, to, ...args);
    };
    let pid, rename;
    const py = (code) => kernel.run(['python3', '-c', code], { cwd: '/tmp' });
    const child = kernel.run(
      [
        'python3',
        '-c',
        [
          'import os, errno, stat',
          "os.makedirs('w/d')",
          "fd=os.open('w/d',os.O_DIRECTORY|os.O_RDONLY)",
          'ino=os.fstat(fd).st_ino',
          'try: os.fchmod(fd,0o711)',
          'except OSError as e: assert e.errno==errno.EAGAIN',
          'os.fchmod(fd,0o721)',
          "print(os.fstat(fd).st_ino==ino,stat.S_IMODE(os.stat('e/d').st_mode)==0o721)",
        ].join('\n'),
      ],
      {
        cwd: '/tmp',
        onStarted: (p) => {
          pid = p;
        },
      }
    );
    let count = 0;
    setTestSyscallHook(async (call) => {
      if (call.pid !== pid || call.op !== 'fd-chmod') return;
      if (++count === 1) {
        rename = py("import os;os.rename('w','e')");
        await entered.promise;
        attempt.resolve();
      } else await rename;
    });
    t.after(() => setTestSyscallHook(undefined));
    try {
      assert.equal(
        await Promise.race([attempt.promise.then(() => true), child.then(() => false)]),
        true
      );
      await Promise.race([
        child,
        new Promise((r) => {
          setTimeout(r, 150).unref();
        }),
      ]);
    } finally {
      resume.resolve();
    }
    const r = await child,
      moved = await rename;
    assert.equal(moved.status, 0, moved.stderr);
    assert.deepEqual(r, { status: 0, stdout: 'True True\n', stderr: '' });
  }
);

test('unrelated writes do not add a directory-state syscall to each fstat', TIMEOUT, async (t) => {
  const { kernel } = await booted(t);
  let pid,
    checks = 0,
    counting = false;
  setTestSyscallHook((call) => {
    if (call.pid !== pid) return;
    if (call.op === 'fd-chmod') counting = !counting;
    if (counting && call.op === 'fd-directory-state') checks++;
  });
  t.after(() => setTestSyscallHook(undefined));
  const r = await kernel.run(
    [
      'python3',
      '-c',
      [
        'import os',
        "os.mkdir('held')",
        "fd=os.open('held',os.O_DIRECTORY|os.O_RDONLY)",
        'ino=os.fstat(fd).st_ino',
        'os.fchmod(fd,0o755)',
        'for i in range(24):',
        "    with open('unrelated','w') as f: f.write(str(i))",
        '    assert os.fstat(fd).st_ino==ino',
        'os.fchmod(fd,0o755)',
      ].join('\n'),
    ],
    {
      cwd: '/tmp',
      onStarted: (p) => {
        pid = p;
      },
    }
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(checks, 0, `${checks} directory-state calls for 24 unrelated writes`);
});

for (const [users, subtree] of [
  ['off', false],
  ['enforce', false],
  ['off', true],
  ['enforce', true],
])
  test(
    `fd and cwd operations after direct removal of the held directory's ${subtree ? 'ancestor' : 'name'} report ENOENT on every call, users ${users}`,
    TIMEOUT,
    async (t) => {
      const root = memoryRoot();
      const kernel = await createNodeKernel({ root, users });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
      let pid,
        removed = false;
      setTestSyscallHook(async (call) => {
        if (call.pid !== pid || call.op !== 'fd-chmod' || removed) return;
        removed = true;
        await (await root.getDirectoryHandle('tmp')).removeEntry('held-dir', { recursive: true });
      });
      t.after(() => setTestSyscallHook(undefined));
      const program = [
        'import os,errno,time',
        `held='/tmp/${subtree ? 'held-dir/sub' : 'held-dir'}'`,
        'os.makedirs(held)',
        'fd=os.open(held,os.O_RDONLY|os.O_DIRECTORY)',
        'os.chdir(held)',
        'try: os.fchmod(fd,0o755)',
        'except OSError: pass',
        'deadline=time.monotonic()+5',
        'while os.path.exists(held) and time.monotonic()<deadline: time.sleep(0.02)',
        'assert not os.path.exists(held)',
        'for _ in range(4):',
        "    for op in [lambda:os.listdir(fd),lambda:os.listdir('.'),lambda:open('new','w'),lambda:os.stat('child')]:",
        '        try: print(op())',
        '        except OSError as e: print(errno.errorcode[e.errno])',
      ].join('\n');
      const run = kernel.run(['python3', '-c', program], {
        cwd: '/tmp',
        onStarted: (p) => {
          pid = p;
        },
      });
      const result = await run;
      assert.equal(removed, true);
      assert.deepEqual(result, { status: 0, stdout: 'ENOENT\n'.repeat(16), stderr: '' });
    }
  );

const DIRECTORY_FD = [
  'import os, stat',
  'flags = os.O_RDONLY | os.O_DIRECTORY',
  "fd = os.open('link', flags)",
  'dup = os.dup(fd)',
  "child = os.posix_spawn('/bin/sh', ['sh', '-c', 'mv tree moved && mkdir -p tree/d'], dict(os.environ))",
  'assert os.waitpid(child, 0)[1] == 0',
  "ino = os.stat('moved/d').st_ino",
  "print('stat', os.fstat(fd).st_ino == ino, os.stat(f'/proc/self/fd/{fd}/').st_ino == ino)",
  'os.fchmod(dup, 0o751)',
  'os.utime(fd, ns=(3000000000, 3000000000))',
  "print('changed', [p for p in ('tree/d', 'moved/d') if stat.S_IMODE(os.stat(p).st_mode) == 0o751 and os.stat(p).st_mtime_ns == 3000000000])",
  "os.rename('moved/d', 'moved/again')",
  "print('again', os.fstat(dup).st_ino == os.stat('moved/again').st_ino, sorted(os.listdir(fd)))",
  'os.close(dup)',
  'os.close(fd)',
].join('\n');

for (const users of ['off', 'enforce']) {
  test(
    `a directory descriptor follows its directory and parent across renames, including when opened through a symlink, users ${users} (#1988)`,
    TIMEOUT,
    async (t) => {
      const kernel = await createNodeKernel({ users });
      t.after(() => kernel.terminate());
      for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
      await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
      if (users === 'enforce') await kernel.users.add({ name: 'cone' });
      const opts = {
        cwd: users === 'off' ? '/home' : '/home/cone',
        ...(users === 'enforce' && { user: 'cone' }),
      };
      const made = await kernel.run(
        ['bash', '-c', 'mkdir -p tree/d && touch tree/d/mark && ln -s tree/d link'],
        opts
      );
      assert.equal(made.status, 0, made.stderr);
      const result = await kernel.run(['python3', '-c', DIRECTORY_FD], opts);
      assert.deepEqual(result, {
        status: 0,
        stdout: "stat True True\nchanged ['moved/d']\nagain True ['mark']\n",
        stderr: '',
      });
    }
  );
}

const SHELL_RELINKED =
  'cd /w/d && mv /w/d /w/held && ln -s /v/sub /w/d && cat x; cat ../m; /bin/pwd; cd /w/e && (cd / && mv /w/e /w/away && ln -s /v/sub /w/e) && cat x; cat ../m; /bin/pwd';

for (const options of [{ users: 'off' }, { users: 'enforce' }, { emscripten: 'kernel' }]) {
  test(
    `a cwd renamed away and its old name made a symlink elsewhere is still the renamed directory, as on Linux: a relative name and .. resolve from it in a WASIX program and in bash, whether the program or another process renamed it, ${JSON.stringify(options)} (#1988)`,
    TIMEOUT,
    async (t) => {
      const kernel = await createNodeKernel(options);
      t.after(() => kernel.terminate());
      for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
      await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
      await kernel.run(['bash', '-c', SETUP], { cwd: '/' });
      const side = await readFile(new URL('fixtures/dlfork/lib/libdlside.so', import.meta.url));
      for (const tag of ['own', 'other']) await kernel.writeFile(`/w/side-${tag}.so`, side);
      const py = await kernel.run(['python3', '-c', RELINKED], { cwd: '/' });
      assert.deepEqual(
        py.stdout.trim().split('\n'),
        [
          'own dlopen 40',
          'own getcwd /w/held',
          'own x held-x',
          'own ../m w-m',
          "own listdir ['x']",
          'other dlopen 40',
          'other getcwd /w/away',
          'other x held-x',
          'other ../m w-m',
          "other listdir ['x']",
        ],
        py.stderr
      );
      await kernel.run(['bash', '-c', SETUP], { cwd: '/' });
      const sh = await kernel.run(['bash', '-c', SHELL_RELINKED], { cwd: '/' });
      assert.equal(sh.stdout, 'held-x\nw-m\n/w/held\nheld-x\nw-m\n/w/away\n', sh.stderr);
    }
  );
}
