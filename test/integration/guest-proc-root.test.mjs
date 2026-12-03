import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

async function install(kernel, dir, name) {
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/${name}/${relative(fileURLToPath(dir), file)}`,
      await readFile(file)
    );
  }
}

const python = [
  'python3',
  '-c',
  `import os,errno,signal
assert os.path.isdir('/proc/self/root')
signal.alarm(0)
try:
 f=open('/proc/self/root/walk-marker','rb')
except OSError as e:
 assert e.errno==errno.ENOENT
 print('gone')
else:
 with f: print('original' if f.read(1)==b'a' else 'wrong file')`,
];
const jspi = typeof WebAssembly.Suspending === 'function';
for (const [mode, options] of [
  ['WASI', {}],
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`a ${mode} lookup cannot cross a replacement root after following the proc link`, {
    timeout: 60000,
    skip: mode === 'JSPI' && !jspi,
  }, async (t) => {
    const kernel = await createNodeKernel({ ...options, users: 'off' });
    t.after(() => kernel.terminate());
    if (mode === 'WASI')
      await install(
        kernel,
        new URL('../../node_modules/@ai-ecoverse/wasix-python/', import.meta.url),
        '@ai-ecoverse/wasix-python'
      );
    else
      for (const file of ['package.json', 'bin/slashcalls', 'bin/slashcalls.wasm'])
        await kernel.writeFile(
          '/node_modules/slashcalls/' + file,
          await readFile(new URL('fixtures/slashcalls/' + file, import.meta.url))
        );
    const argv = mode === 'WASI' ? python : ['slashcalls', 'proc-root'];
    await kernel.writeFile('/walk-marker', 'a');
    const original = await kernel.run(argv, { cwd: '/' });
    assert.deepEqual([original.status, original.stdout], [0, 'original\n'], original.stderr);
    let pid,
      armed = false,
      changed = false;
    setTestSyscallHook(async (c) => {
      if (c.pid !== pid) return;
      if (c.op === 'proc-alarm') armed = true;
      if (armed && c.op === 'path-request' && c.path === '/walk-marker' && !changed) {
        changed = true;
        await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/' });
        await kernel.writeFile('/walk-marker', 'b');
      }
    });
    t.after(() => setTestSyscallHook(undefined));
    const raced = await kernel.run(argv, {
      cwd: '/',
      onStarted: (p) => {
        pid = p;
      },
    });
    assert.equal(changed, true, raced.stderr);
    assert.deepEqual([raced.status, raced.stdout], [0, 'gone\n'], raced.stderr);
  });
}

async function exitProbe(t) {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await install(
    kernel,
    new URL('../../node_modules/@ai-ecoverse/wasix-python/', import.meta.url),
    '@ai-ecoverse/wasix-python'
  );
  await kernel.writeFile(
    '/node_modules/exitprobe/package.json',
    JSON.stringify({ slicc: { commands: { exitprobe: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/exitprobe/main.mjs',
    'export default async function(ctx){ctx.sync.cred();return 23;}'
  );
  return kernel;
}

test('a WASIX spawn of /proc/self/root refuses a replacement root between child lookup and admission (#2292)', {
  timeout: 60000,
}, async (t) => {
  const k = await exitProbe(t);
  let parent,
    changed = false;
  setTestSyscallHook(async (c) => {
    if (c.pid !== parent || c.op !== 'proc-spawn' || changed) return;
    changed = true;
    await k.mount({ type: 'tmpfs', source: 'tmpfs', target: '/' });
    await k.writeFile(
      '/node_modules/exitprobe/package.json',
      JSON.stringify({ slicc: { commands: { exitprobe: { abi: 'js', module: 'main.mjs' } } } })
    );
    await k.writeFile('/node_modules/exitprobe/main.mjs', 'export default function(){return 24;}');
  });
  t.after(() => setTestSyscallHook(undefined));
  const py = [
    'import os',
    'try: p=os.posix_spawn("/proc/self/root/bin/exitprobe",["exitprobe"],{})',
    'except FileNotFoundError: os._exit(41)',
    'os._exit(os.waitstatus_to_exitcode(os.waitpid(p,0)[1]))',
  ].join('\n');
  const r = await k.run(['python3', '-c', py], {
    cwd: '/',
    onStarted: (pid) => {
      parent = pid;
    },
  });
  assert.equal(changed, true);
  assert.deepEqual(r, { status: 41, stdout: '', stderr: '' });
});

for (const before of [false, true]) {
  test(`proc-root exec ${before ? 'refuses a generation change before spawn admission' : 'does not pin the root or lose the admitted child status while waiting'}`, {
    timeout: 60000,
  }, async (t) => {
    const kernel = await exitProbe(t);
    const waiting = Promise.withResolvers(),
      child = Promise.withResolvers(),
      release = Promise.withResolvers();
    let pid,
      changed = false;
    const remount = () => kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/' });
    setTestSyscallHook(async (c) => {
      if (c.pid === pid && c.op === 'proc-spawn' && before && !changed) {
        changed = true;
        await remount();
      }
      if (c.pid === pid && c.op === 'proc-exec') c.onBlock(waiting.resolve);
      if (!before && c.pid !== pid && c.op === 'proc-cred') {
        child.resolve();
        await release.promise;
      }
    });
    t.after(() => setTestSyscallHook(undefined));
    const run = kernel.run(
      [
        'python3',
        '-c',
        "import os,errno\ntry: os.execv('/proc/self/root/bin/exitprobe',['exitprobe'])\nexcept OSError as e: os._exit(41 if e.errno==errno.ENOENT else 42)",
      ],
      {
        cwd: '/',
        onStarted: (p) => {
          pid = p;
        },
      }
    );
    try {
      if (!before) {
        assert.equal(
          await Promise.race([
            Promise.all([waiting.promise, child.promise]).then(() => true),
            run.then(() => false),
          ]),
          true
        );
        await remount();
        changed = true;
      }
    } finally {
      release.resolve();
    }
    const r = await run;
    assert.equal(changed, true);
    assert.equal(r.status, before ? 41 : 23, r.stderr);
  });
}

test('a generation change after path_open admits a directory does not hide its descriptor', {
  timeout: 60000,
}, async (t) => {
  const kernel = await exitProbe(t);
  await kernel.writeFile('/open-dir/marker', 'a');
  let pid,
    armed = false,
    allocated = false,
    changed = false;
  setTestSyscallHook(async (c) => {
    if (c.pid !== pid) return;
    if (armed && allocated && !changed && (c.op === 'root-check' || c.op === 'proc-alarm')) {
      changed = true;
      await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/' });
    }
    if (c.op === 'proc-alarm') armed = !armed;
    if (armed && c.op === 'fd-reserve') allocated = true;
  });
  t.after(() => setTestSyscallHook(undefined));
  const r = await kernel.run(
    [
      'python3',
      '-c',
      "import os,signal\nsignal.alarm(0)\nfd=os.open('/proc/self/root/open-dir',os.O_RDONLY|os.O_DIRECTORY)\nsignal.alarm(0)\nos.close(fd)",
    ],
    {
      cwd: '/',
      onStarted: (p) => {
        pid = p;
      },
    }
  );
  assert.equal(changed, true, r.stderr);
  assert.equal(r.status, 0, r.stderr);
});

test('a bound FIFO open releases the root before waiting for its writer', {
  timeout: 60000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await install(
    kernel,
    new URL('../../node_modules/@ai-ecoverse/wasix-python/', import.meta.url),
    '@ai-ecoverse/wasix-python'
  );
  const made = await kernel.run(['python3', '-c', "import os; os.mkfifo('/tmp/root-fifo')"], {
    cwd: '/',
  });
  assert.equal(made.status, 0, made.stderr);
  const waiting = Promise.withResolvers();
  let pid;
  setTestSyscallHook((c) => {
    if (c.pid === pid && c.op === 'fd-open-vfs') c.onBlock(waiting.resolve);
  });
  t.after(() => setTestSyscallHook(undefined));
  const run = kernel.run(
    [
      'python3',
      '-c',
      "import os; fd=os.open('/proc/self/root/tmp/root-fifo',os.O_RDONLY); print(os.read(fd,1).decode()); os.close(fd)",
    ],
    {
      cwd: '/',
      onStarted: (p) => {
        pid = p;
      },
    }
  );
  assert.equal(await Promise.race([waiting.promise.then(() => true), run.then(() => false)]), true);
  try {
    await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/' });
    await kernel.umount('/');
  } finally {
    const writer = await kernel.run(
      [
        'python3',
        '-c',
        "import os; fd=os.open('/tmp/root-fifo',os.O_WRONLY|os.O_NONBLOCK); os.write(fd,b'x'); os.close(fd)",
      ],
      { cwd: '/' }
    );
    assert.equal(writer.status, 0, writer.stderr);
  }
  const result = await run;
  assert.deepEqual([result.status, result.stdout], [0, 'x\n'], result.stderr);
});

test('JS readlink marks a replaced proc root deleted in the sync and async APIs', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await kernel.writeFile(
    '/node_modules/rootread/package.json',
    JSON.stringify({ slicc: { commands: { rootread: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/rootread/main.mjs',
    `export default async function(ctx) {
      const path='/proc/self/root';
      const refused=async fn=>{try {await fn();return 'found';} catch(e){return e.code;}};
      const lookup=()=>refused(()=>ctx.fs.stat(path+'/../../../walk-marker'));
      const first=[await ctx.fs.readlink(path), await lookup(), await refused(()=>ctx.open(path+'/walk-marker'))];
      ctx.sync.cred();
      await ctx.write(1,[...first,await ctx.fs.readlink(path),ctx.sync.fs.readlink(path),await lookup(),await refused(()=>ctx.sync.fs.stat(path+'/../../../walk-marker'))].join('\\n'));
    }`
  );
  await kernel.writeFile('/walk-marker', 'a');
  let swapped = false,
    pid;
  setTestSyscallHook(async (c) => {
    if (c.pid === pid && c.op === 'proc-cred' && !swapped) {
      swapped = true;
      await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/' });
      await kernel.writeFile('/walk-marker', 'b');
    }
  });
  t.after(() => setTestSyscallHook(undefined));
  const got = await kernel.run(['rootread'], {
    cwd: '/',
    onStarted: (p) => {
      pid = p;
    },
  });
  assert.equal(swapped, true);
  assert.deepEqual(
    [got.status, got.stdout],
    [0, ['/', 'ENOENT', 'ENOENT', '/ (deleted)', '/ (deleted)', 'ENOENT', 'ENOENT'].join('\n')],
    got.stderr
  );
});
