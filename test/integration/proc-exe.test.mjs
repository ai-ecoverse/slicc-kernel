import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { hostfsProxy } from './hostfs-proxy.mjs';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixture = new URL('./fixtures/exetest/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

test('/proc/self/exe links to the file a program was run from, a copy run by path keeps the argv[0] it was given, and a command from PATH its name (#1264, homescoop#1269)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  for (const file of ['package.json', 'bin/exetest.wasm']) {
    await kernel.writeFile(`/node_modules/exetest/${file}`, await readFile(new URL(file, fixture)));
  }
  const bash = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
  assert.deepEqual(
    await bash(
      'mkdir -p /tmp/v/bin && cp /node_modules/exetest/bin/exetest.wasm /tmp/v/bin/prog && exetest && /tmp/v/bin/prog && cd /tmp/v/bin && ./prog && ln -s /tmp/v/bin/prog /tmp/lnk && /tmp/lnk && PATH=/tmp/v/bin:$PATH prog'
    ),
    {
      status: 0,
      stdout: [
        'exe=/node_modules/exetest/bin/exetest.wasm argv0=exetest',
        'exe=/tmp/v/bin/prog argv0=/tmp/v/bin/prog',
        'exe=/tmp/v/bin/prog argv0=./prog',
        'exe=/tmp/v/bin/prog argv0=/tmp/lnk',
        'exe=/tmp/v/bin/prog argv0=prog',
        '',
      ].join('\n'),
      stderr: '',
    }
  );
  assert.deepEqual(
    await bash(
      'readlink /proc/self/exe; readlink /proc/$$/exe; ls /proc/self | tr "\\n" " " && echo && readlink /proc/self/root && test -d /proc/self/root/tmp'
    ),
    {
      status: 0,
      stdout:
        '/node_modules/@ai-ecoverse/wasm-coreutils/bin/coreutils\n/node_modules/@ai-ecoverse/wasm-bash/bin/bash\ncmdline comm exe fd root stat statm status \n/\n',
      stderr: '',
    }
  );
});

test("a process cone can see but not trace (root with cone as its real uid) has an exe cone may not readlink, EACCES as on Linux, while root and cone's own processes read theirs (#1264 review)", {
  timeout: 120_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  const held = kernel.run(
    [
      'python3',
      '-c',
      'import os,time; os.setresuid(1000,0,0); open("/tmp/mixed","w").write(str(os.getpid())); os.chmod("/tmp/mixed",0o644); [time.sleep(0.05) for _ in range(600) if not os.path.exists("/tmp/done")]',
    ],
    { cwd: '/' }
  );
  for (;;) {
    const text = await kernel.readFile('/tmp/mixed').catch(() => undefined);
    if (text && text.length > 0) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const python = '/node_modules/@ai-ecoverse/wasix-python/bin/python.wasm';
  const sh = (script, user) =>
    kernel.run(['bash', '-c', script], { cwd: '/', ...(user ? { user } : {}) });
  assert.deepEqual(
    await sh(
      "p=$(cat /tmp/mixed); tail -n +9 /proc/$p/status | head -1; readlink -v /proc/$p/exe; echo rc=$?; readlink /proc/self/exe; python3 -c \"import os; os.readlink('/proc/$p/exe')\" 2>&1 | tail -1; python3 -c \"open('/proc/$p/exe', 'rb')\" 2>&1 | tail -1",
      'cone'
    ),
    {
      status: 0,
      stdout: `Uid:\t1000\t0\t0\t0\nrc=1\n/node_modules/@ai-ecoverse/wasm-coreutils/bin/coreutils\nPermissionError: [Errno 2] Permission denied: '/proc/1000/exe'\nPermissionError: [Errno 2] Permission denied: '/proc/1000/exe'\n`,
      stderr: 'readlink: /proc/1000/exe: Permission denied\n',
    }
  );
  assert.deepEqual(await sh('readlink /proc/$(cat /tmp/mixed)/exe'), {
    status: 0,
    stdout: `${python}\n`,
    stderr: '',
  });
  const target = new TextDecoder().decode(await kernel.readFile('/tmp/mixed')).trim();
  const root = '/proc/' + target + '/root';
  const denied = await sh('readlink -v ' + root, 'cone');
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /Permission denied/);
  await assert.rejects(kernel.run([root + '/bin/true'], { user: 'cone' }), { code: 'EACCES' });
  assert.equal((await kernel.run([root + '/bin/true'])).status, 0);
  await kernel.writeFile('/tmp/done', '');
  await held;
});

test('a credential drop denies a same-UID peer proc links until a readable exec', {
  timeout: 120000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  const { uid, gid } = await kernel.users.add({ name: 'cone' });
  await install(kernel, 'wasix-python');
  const after =
    'import os, signal; print(os.readlink("/proc/self/cwd"),flush=True); signal.alarm(0)';
  const before = [
    'import os,signal',
    `os.setresgid(${gid},${gid},${gid})`,
    `os.setresuid(${uid},${uid},${uid})`,
    'print(os.readlink("/proc/self/cwd"),flush=True)',
    'signal.alarm(0)',
    'child=os.fork()',
    'if child==0:',
    ' print(os.readlink("/proc/self/cwd"),flush=True); signal.alarm(0); os._exit(0)',
    'assert os.waitpid(child,0)[1]==0',
    `os.execvp('python3',['python3','-c',${JSON.stringify(after)}])`,
  ].join('\n');
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers());
  const resumes = gates.map(() => Promise.withResolvers());
  let phase = 0,
    pid;
  setTestSyscallHook(async (c) => {
    if (c.op !== 'proc-alarm' || phase >= gates.length) return;
    const n = phase++;
    gates[n].resolve(c.pid);
    await resumes[n].promise;
  });
  const target = kernel.run(['python3', '-c', before], {
    cwd: '/tmp',
    env: { PYTHON_FORK: 'true' },
    onStarted: (p) => {
      pid = p;
    },
  });
  const inspect = [
    'import os,sys',
    'for leaf in ("exe", "cwd", "root"):',
    ' try: print(os.readlink(sys.argv[1]+"/"+leaf))',
    ' except PermissionError: print("EACCES")',
  ].join('\n');
  const look = (user, targetPid) =>
    kernel.run(['python3', '-c', inspect, `/proc/${targetPid}`], { cwd: '/tmp', user });
  try {
    for (const [n, gate] of gates.entries()) {
      const paused = await Promise.race([
        gate.promise,
        target.then((r) => {
          throw new Error(
            'target exited before barrier ' + n + ': ' + r.status + ' ' + r.stderr + ' ' + r.stdout
          );
        }),
      ]);
      const targetPid = n === 1 ? paused : pid;
      const peer = await look('cone', targetPid);
      const admin = await look(undefined, targetPid);
      assert.equal(admin.status, 0, admin.stderr);
      assert.match(admin.stdout, /^\/node_modules\/.+\.wasm\n\/tmp\n\/\n$/);
      assert.deepEqual(
        [peer.status, peer.stdout],
        [0, n < 2 ? 'EACCES\n'.repeat(3) : admin.stdout],
        peer.stderr
      );
      resumes[n].resolve();
    }
    const r = await target;
    assert.deepEqual([r.status, r.stdout], [0, '/tmp\n/tmp\n/tmp\n'], r.stderr);
  } finally {
    setTestSyscallHook(undefined);
    for (const resume of resumes) resume.resolve();
  }
});

test('an ordinary user can run an execute-only image without exposing its exe to a matching peer', {
  timeout: 60000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  const path = '/node_modules/imagecheck/target.mjs';
  const commands = {
    target: { abi: 'js', module: 'target.mjs' },
    peer: { abi: 'js', module: 'peer.mjs' },
  };
  await kernel.writeFile(
    '/node_modules/imagecheck/package.json',
    JSON.stringify({ slicc: { commands } })
  );
  await kernel.writeFile(
    path,
    `export default async function(ctx){const own=ctx.sync.fs.readlink('/proc/self/exe');ctx.sync.cred();await ctx.write(1,own);}`
  );
  await kernel.writeFile(
    '/node_modules/imagecheck/peer.mjs',
    `export default async function(ctx){try{await ctx.write(1,ctx.sync.fs.readlink(ctx.argv[1]));}catch(e){await ctx.write(1,e.code);}}`
  );
  for (const mode of [0o111, 0o555]) {
    await kernel.chmod(path, mode);
    let pid;
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    setTestSyscallHook(async (c) => {
      if (c.op === 'proc-cred' && c.pid === pid) {
        entered.resolve();
        await release.promise;
      }
    });
    const target = kernel.run(['target'], {
      cwd: '/tmp',
      user: 'cone',
      onStarted: (p) => {
        pid = p;
      },
    });
    try {
      assert.equal(
        await Promise.race([entered.promise.then(() => true), target.then(() => false)]),
        true
      );
      const peer = await kernel.run(['peer', `/proc/${pid}/exe`], { cwd: '/tmp', user: 'cone' });
      assert.deepEqual(
        [peer.status, peer.stdout],
        [0, mode === 0o111 ? 'EACCES' : path],
        peer.stderr
      );
    } finally {
      release.resolve();
      setTestSyscallHook(undefined);
    }
    const r = await target;
    assert.deepEqual([r.status, r.stdout], [0, path], r.stderr);
  }
});

test('a WASI program can stat, open and read /proc/self/exe as the program file, while lstat and readlink show the link (#1273)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  const python = '/node_modules/@ai-ecoverse/wasix-python/bin/python.wasm';
  const script = [
    'import os, stat',
    "p = '/proc/self/exe'",
    'print(stat.S_ISLNK(os.lstat(p).st_mode), os.readlink(p))',
    `print(os.stat(p).st_size == os.stat('${python}').st_size, stat.S_ISREG(os.stat(p).st_mode))`,
    "print(open(p, 'rb').read(4))",
    'for mode in (os.O_WRONLY, os.O_RDWR, os.O_RDONLY | os.O_TRUNC):',
    '    try: os.open(p, mode); print("opened")',
    '    except OSError as e: print(e.strerror)',
    `print(os.stat('${python}').st_size == os.stat(p).st_size)`,
    "root = '/proc/self/root'",
    "print(os.readlink(root), os.path.samestat(os.stat(root), os.stat('/')), os.path.samestat(os.stat(root + '/tmp'), os.stat('/tmp')))",
  ].join('\n');
  const r = await kernel.run(['python3', '-c', script], { cwd: '/' });
  assert.deepEqual(r, {
    status: 0,
    stdout: `True ${python}\nTrue True\nb'\\x00asm'\n${'Read-only file system\n'.repeat(3)}True\n/ True True\n`,
    stderr: '',
  });
});

test('a symlink to /proc/self/exe opens the program file, and exe keeps to the running file when its name is moved or replaced (#1317)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  const python = '/node_modules/@ai-ecoverse/wasix-python/bin/python.wasm';
  const script = [
    'import os',
    "p = '/proc/self/exe'",
    "os.symlink(p, '/tmp/exe')",
    `print(os.stat('/tmp/exe').st_size == os.stat('${python}').st_size, open('/tmp/exe', 'rb').read(4))`,
    'try: os.open("/tmp/exe", os.O_WRONLY)',
    'except OSError as e: print(e.strerror)',
    'def look():',
    '    try: print(os.readlink(p), os.stat(p).st_size, open(p, "rb").read(4))',
    '    except OSError as e: print(os.readlink(p), e.strerror)',
    `os.rename('${python}', '${python}.old')`,
    'look()',
    `open('${python}', 'wb').write(b'other')`,
    'look()',
    `os.replace('${python}.old', '${python}')`,
    'print(open(p, "rb").read(4))',
  ].join('\n');
  const r = await kernel.run(['python3', '-c', script], { cwd: '/' });
  const gone = `${python} (deleted) No such file or directory\n`;
  assert.deepEqual(r, {
    status: 0,
    stdout: `True b'\\x00asm'\nRead-only file system\n${gone}${gone}b'\\x00asm'\n`,
    stderr: '',
  });
});

test('a WASI program run from a tmpfs or a hostfs mount reads its /proc/self/exe link without "(deleted)" (#1317)', {
  timeout: 300_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-exe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const proxy = await hostfsProxy({ folders: { project: dir }, capabilities: { ranges: true } });
  t.after(() => proxy.close());
  const kernel = await createNodeKernel({
    hostfs: (mount, { readonly }) => proxy.grant(mount, readonly),
  });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.writeFile('/mnt/t/.keep', '');
  await kernel.writeFile('/mnt/h/.keep', '');
  await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/t' });
  await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/h' });
  await kernel.writeFile('/mnt/t/prog', await readFile(new URL('bin/exetest.wasm', fixture)));
  await writeFile(join(dir, 'prog'), await readFile(new URL('bin/exetest.wasm', fixture)));
  await utimes(join(dir, 'prog'), 1_700_000_000.123456, 1_700_000_000.123456);
  const r = await kernel.run(
    ['bash', '-c', 'chmod +x /mnt/t/prog /mnt/h/prog; /mnt/t/prog && /mnt/h/prog'],
    {
      cwd: '/',
    }
  );
  assert.deepEqual(r, {
    status: 0,
    stdout: 'exe=/mnt/t/prog argv0=/mnt/t/prog\nexe=/mnt/h/prog argv0=/mnt/h/prog\n',
    stderr: '',
  });
});

test('/proc/self/exe of a program whose directory becomes unsearchable is not deleted: readlink keeps the plain path and following it fails with EACCES (#1329)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  const bin = '/node_modules/@ai-ecoverse/wasix-python/bin';
  const script = [
    'import os, time',
    "open('/tmp/x1329/ready', 'w').close()",
    "while not os.path.exists('/tmp/x1329/go'): time.sleep(0.01)",
    "print(os.readlink('/proc/self/exe'))",
    'try:',
    "    os.stat('/proc/self/exe'); print('stat ok')",
    'except OSError as e:',
    '    print(e.strerror)',
  ].join('\n');
  await kernel.run(['bash', '-c', 'rm -rf /tmp/x1329 && mkdir -m 777 /tmp/x1329'], { cwd: '/' });
  const running = kernel.run(['python3', '-c', script], { cwd: '/', user: 'cone' });
  const ready = () =>
    kernel.readFile('/tmp/x1329/ready').then(
      () => true,
      () => false
    );
  while (!(await ready())) await new Promise((resolve) => setTimeout(resolve, 10));
  await kernel.run(['bash', '-c', `chmod 700 ${bin} && touch /tmp/x1329/go`], { cwd: '/' });
  const r = await running;
  await kernel.run(['bash', '-c', `chmod 755 ${bin}`], { cwd: '/' });
  assert.deepEqual(r, { status: 0, stdout: `${bin}/python.wasm\nPermission denied\n`, stderr: '' });
});

for (const when of ['after', 'start', 'removed', 'twice']) {
  const phrase = {
    after:
      'replaced right after the kernel has read it runs the bytes its /proc/self/exe identity names, never the old bytes under the new identity (#1329)',
    start:
      'replaced as soon as the kernel starts reading it runs the bytes its /proc/self/exe identity names, never the old bytes under the new identity (#1329)',
    removed:
      'removed right after the kernel has read it still starts, from the bytes it read (#1468)',
    twice:
      'replaced by another file twice, once after each read, runs the second read and its /proc/self/exe shows it deleted (#1468)',
  }[when];
  test(`a program ${phrase}`, {
    timeout: 120_000,
  }, async (t) => {
    const { memoryRoot } = await import('../../dist/node.js');
    const second = await readFile(new URL('bin/exetest.wasm', fixture));
    const first =
      when === 'removed' ? second : await readFile(new URL('../idtest/bin/idtest.wasm', fixture));
    let swap;
    let reads = 0;

    const wrap = (handle) => {
      if (handle.kind === 'directory')
        return new Proxy(handle, {
          get(target, key) {
            if (key === 'getDirectoryHandle' || key === 'getFileHandle')
              return async (...args) => wrap(await target[key](...args));
            if (key === 'values')
              return async function* () {
                for await (const child of target.values()) yield wrap(child);
              };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      if (handle.name !== 'prog') return handle;
      return new Proxy(handle, {
        get(target, key) {
          if (key === 'getFile')
            return async () => {
              const file = await target.getFile();
              const read = file.arrayBuffer.bind(file);
              file.arrayBuffer = async () => {
                const now = ++reads === 2;
                if (now && when === 'start') await swap?.(target);
                const bytes = await read();
                if (now && when !== 'start') await swap?.(target);
                if (reads === 3 && when === 'twice') await again?.();
                return bytes;
              };
              return file;
            };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const kernel = await createNodeKernel({ root: wrap(memoryRoot()) });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await kernel.writeFile('/tmp/p/prog', first);
    await kernel.run(['bash', '-c', 'chmod 755 /tmp/p/prog'], { cwd: '/' });
    const over = async (bytes) => {
      await kernel.writeFile('/tmp/p/next', bytes);
      await kernel.run(['bash', '-c', 'chmod 755 /tmp/p/next && mv /tmp/p/next /tmp/p/prog'], {
        cwd: '/',
      });
    };
    let again =
      when === 'twice'
        ? async () => {
            again = undefined;
            await over(first);
          }
        : undefined;
    swap = async () => {
      swap = undefined;
      if (when === 'twice') return over(second);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (when === 'removed') await kernel.run(['rm', '/tmp/p/prog'], { cwd: '/' });
      else await kernel.writeFile('/tmp/p/prog', second);
    };
    const r = await kernel.run(['/tmp/p/prog'], { cwd: '/' });
    const exe = when === 'removed' || when === 'twice' ? '/tmp/p/prog (deleted)' : '/tmp/p/prog';
    assert.deepEqual(r, { status: 0, stdout: `exe=${exe} argv0=/tmp/p/prog\n`, stderr: '' });
  });
}
