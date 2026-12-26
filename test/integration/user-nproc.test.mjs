import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKernel } from '../../dist/index.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { NPROC_KEY } from '../../src/fs/nproc.ts';

const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const HOME = '/home/cone';
const FORK = { env: { PYTHON_FORK: 'true' } };
const SMALL = ['wasm-bash', 'wasm-coreutils'];
const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

const HOLD = `export default async function main(ctx) {
  await ctx.write(1, 'up');
  for (;;) {
    if (await ctx.fs.stat(ctx.argv[1]).then(() => true, () => false)) return 0;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}`;
const STARTS = `export default async function main(ctx) {
  const argv = ['/usr/bin/true'];
  const said = [];
  for (const start of [
    async () => (await (await ctx.spawn({ argv })).wait()).status,
    async () => (await ctx.sync.spawn({ argv }).wait()).status,
    async () => {
      const { error, status } = ctx.sync.run({ argv });
      return error?.code ?? status;
    },
  ]) said.push(await start().catch((err) => err.code));
  await ctx.write(1, said.join(' '));
}`;
const SWITCHES = `export default async function main(ctx) {
  const uid = Number(ctx.argv[1]);
  const change = ctx.argv[2] === 'effective' ? { euid: uid } : { ruid: uid, euid: uid, suid: uid };
  const argv = ['/usr/bin/true'];
  const start = async () => (await (await ctx.spawn({ argv })).wait()).status;
  const said = [];
  ctx.sync.setcred(change);
  said.push(await start().catch((err) => err.code));
  if (ctx.argv[2] === 'effective') {
    ctx.sync.setcred({ euid: 0 });
    said.push(await start().catch((err) => err.code));
  }
  await ctx.write(1, said.join(' '));
}`;
const PYTHON = `
import errno, os, subprocess, threading
def fork():
    pid = os.fork()
    if pid == 0: os._exit(0)
    return os.waitpid(pid, 0)[1]
def spawn():
    return os.waitpid(os.posix_spawn('/usr/bin/true', ['true'], {}), 0)[1]
def run(): return subprocess.run(['/usr/bin/true']).returncode
def tried(start):
    try: return str(start())
    except OSError as err: return errno.errorcode[err.errno]
starts = [spawn, run] + ([fork] if os.environ.get('PYTHON_FORK') else [])
said = [tried(start) for start in starts]
def threaded(): said.extend(tried(start) for start in starts)
thread = threading.Thread(target=threaded); thread.start(); thread.join()
print(' '.join(said))
`;
const LATE = `
import os, sys
os.setuid(int(sys.argv[1]))
print(os.getuid(), flush=True)
os.execv('/usr/bin/echo', ['echo', 'replaced'])
`;
const RAISE = `
import errno, os, resource
resource.setrlimit(resource.RLIMIT_NPROC, (99, 99))
try: os.posix_spawn('/usr/bin/true', ['true'], {}); print('started')
except OSError as err: print(errno.errorcode[err.errno])
`;

const packaged = new Map();
function filesOf(base, to) {
  if (!packaged.has(to)) {
    const read = async () => {
      const files = [];
      for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
        const file = join(e.parentPath, e.name);
        if (e.isFile() && !e.name.endsWith('.a'))
          files.push([`${to}/${relative(fileURLToPath(base), file)}`, await readFile(file)]);
      }
      return files;
    };
    packaged.set(to, read());
  }
  return packaged.get(to);
}

async function prepared(kernel, packages) {
  const install = async (base, to) => {
    for (const [path, bytes] of await filesOf(base, to)) await kernel.writeFile(path, bytes);
  };
  for (const name of packages)
    await install(new URL(`${name}/`, modules), `/node_modules/@ai-ecoverse/${name}`);
  await install(new URL('./fixtures/exectest/', import.meta.url), '/node_modules/exectest');
  const commands = {
    hold: { abi: 'js', module: 'hold.mjs' },
    starts: { abi: 'js', module: 'starts.mjs' },
    switches: { abi: 'js', module: 'switches.mjs' },
  };
  await kernel.writeFile(
    '/node_modules/nproc/package.json',
    JSON.stringify({ slicc: { commands } })
  );
  await kernel.writeFile('/node_modules/nproc/hold.mjs', HOLD);
  await kernel.writeFile('/node_modules/nproc/starts.mjs', STARTS);
  await kernel.writeFile('/node_modules/nproc/switches.mjs', SWITCHES);
  for (const [name, text] of Object.entries({ starts: PYTHON, late: LATE, raise: RAISE }))
    await kernel.writeFile(`/srv/${name}.py`, text);
  await kernel.writeFile('/srv/Makefile', 'all:\n\t@/usr/bin/true\n');
  const { uid } = await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/cone', 'NOPASSWD cone Cmnd *\n', { mode: 0o440 });
  return uid;
}

async function started(t, options = {}, packages = SMALL) {
  const kernel = await createNodeKernel({ root: memoryRoot(), ...options });
  t.after(() => kernel.terminate());
  return { kernel, uid: await prepared(kernel, packages) };
}

let roots = 0;
async function tabs(t, meta = new MemoryMeta()) {
  const root = memoryRoot();
  const channel = `slicc-kernel-dirs:nproc-${process.pid}-${roots++}`;
  const open = async (options = {}) => {
    setTestRootChannel(channel);
    try {
      const kernel = await createNodeKernel({ root, meta, ...options });
      t.after(() => kernel.terminate());
      return kernel;
    } finally {
      setTestRootChannel(undefined);
    }
  };
  const first = await open();
  return { first, uid: await prepared(first, SMALL), open };
}

const cone = (kernel, argv, options = {}) =>
  kernel.run(argv, { user: 'cone', cwd: HOME, ...options });
const code = (expected) => (err) => {
  assert.equal(err.code, expected, err.stack);
  return true;
};
const refused = (kernel, argv = ['true']) => assert.rejects(cone(kernel, argv), code('EAGAIN'));
const go = (kernel, name) => kernel.writeFile(`/srv/${name}`, 'go');

async function held(kernel, name, options = {}) {
  const up = Promise.withResolvers();
  const program = { ended: false };
  program.done = cone(kernel, ['hold', `/srv/${name}`], {
    onStdout: (text) => text && up.resolve(),
    ...options,
  }).finally(() => {
    program.ended = true;
  });
  await Promise.race([up.promise, program.done]);
  return program;
}

for (const [host, options] of [
  ["Emscripten's glue", {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { emscripten: 'kernel', blocking: 'async' }],
  ["users: 'report'", { users: 'report' }],
]) {
  test(`at the ceiling fork, posix_spawn and spawn fail with EAGAIN, below it they work: ${host}`, {
    ...TIMEOUT,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const { kernel } = await started(t, options, [...SMALL, 'wasix-python', 'wasm-gmake']);
    assert.equal(kernel.supports('user-nproc'), true);
    const python = async (more) => {
      const r = await cone(kernel, ['python3', '-W', 'ignore', '/srv/starts.py'], more);
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const make = () => cone(kernel, ['make', '-f', '/srv/Makefile']);
    const js = async () => (await cone(kernel, ['starts'])).stdout;
    const scripted = options.blocking !== 'async';

    await kernel.users.setNproc('cone', 1);
    assert.equal(await python(), Array(4).fill('EAGAIN').join(' '));
    assert.equal(await python(FORK), Array(6).fill('EAGAIN').join(' '));
    assert.match((await cone(kernel, ['exectest', 'fork'])).stdout, /^parent \d+\nchild -1 0\n$/);
    assert.match((await make()).stderr, /true: Resource temporarily unavailable/);
    if (scripted) assert.equal(await js(), 'EAGAIN EAGAIN EAGAIN');
    assert.deepEqual(await kernel.users.nproc('cone'), { limit: 1, used: 0 });

    await kernel.users.setNproc('cone', 2);
    assert.equal(await python(), Array(4).fill('0').join(' '));
    assert.equal(await python(FORK), Array(6).fill('0').join(' '));
    const forked = await cone(kernel, ['exectest', 'fork']);
    assert.match(forked.stdout, /\nchild \d+ 0\n$/);
    assert.equal((await make()).status, 0);
    if (scripted) assert.equal(await js(), '0 0 0');
    assert.deepEqual(await kernel.users.nproc('cone'), { limit: 2, used: 0 });
  });

  test(`a program that execs keeps its one place: ${host}`, {
    ...TIMEOUT,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const { kernel } = await started(t, options, [...SMALL, 'wasix-python']);
    await kernel.users.setNproc('cone', 1);
    const chain = 'exec bash -c "exec python3 /srv/starts.py"';
    assert.equal(
      (await cone(kernel, ['bash', '-c', chain])).stdout,
      'EAGAIN EAGAIN EAGAIN EAGAIN\n'
    );
    const shown = await cone(kernel, ['exectest', 'exec']);
    assert.match(shown.stdout, /^before (\d+)\nimage \1 \d+\n$/);
    const missing = 'shopt -s execfail; exec /srv/none 2>/dev/null; exec python3 /srv/starts.py';
    assert.equal(
      (await cone(kernel, ['bash', '-c', missing])).stdout,
      'EAGAIN EAGAIN EAGAIN EAGAIN\n'
    );
    await kernel.users.setNproc('cone', 2);
    assert.equal((await cone(kernel, ['bash', '-c', chain])).stdout, '0 0 0 0\n');
    assert.deepEqual(await kernel.users.nproc('cone'), { limit: 2, used: 0 });
  });
}

test('a shell that forks at the ceiling goes on once another program ends', TIMEOUT, async (t) => {
  const { kernel } = await started(t, { emscripten: 'kernel' });
  await kernel.users.setNproc('cone', 2);
  const other = await held(kernel, 'a');
  let told = '';
  const shell = cone(kernel, ['bash', '-c', '(exit 3); echo $?'], {
    onStderr: (text) => {
      if (told === '') void go(kernel, 'a');
      told += text;
    },
  });
  const r = await shell;
  assert.equal(r.stdout, '3\n');
  assert.match(told, /fork: retry: Resource temporarily unavailable/);
  assert.equal((await other.done).status, 0);
});

test(
  'a program counts for the user it runs as, not for the one who started it',
  TIMEOUT,
  async (t) => {
    const { kernel, uid } = await started(t, {}, [...SMALL, 'wasix-python']);
    await kernel.users.add({ name: 'dot' });
    await kernel.users.setNproc('cone', 2);
    const rooted = await held(kernel, 'root', { user: 'root' });
    const dotted = await held(kernel, 'dot', { user: 'dot', cwd: '/' });
    assert.deepEqual(await kernel.users.nproc('cone'), { limit: 2, used: 0 });

    const up = Promise.withResolvers();
    const sudo = cone(kernel, ['sudo', 'bash', '-c', 'hold /srv/sudo; :'], {
      onStdout: (text) => text && up.resolve(),
    });
    await Promise.race([up.promise, sudo.then((r) => assert.fail(JSON.stringify(r)))]);
    assert.deepEqual(await kernel.users.nproc('cone'), { limit: 2, used: 1 });
    assert.equal((await cone(kernel, ['id', '-un'])).stdout, 'cone\n');

    const down = Promise.withResolvers();
    const lowered = kernel.run(['sudo', '-u', 'cone', 'hold', '/srv/down'], {
      cwd: '/',
      onStdout: (text) => text && down.resolve(),
    });
    await Promise.race([down.promise, lowered.then((r) => assert.fail(JSON.stringify(r)))]);
    assert.deepEqual(await kernel.users.nproc('cone'), { limit: 2, used: 2 });
    await refused(kernel);
    assert.equal((await kernel.run(['true'], { cwd: '/' })).status, 0);
    assert.equal((await kernel.run(['true'], { cwd: '/', user: 'dot' })).status, 0);

    await go(kernel, 'down');
    await lowered;
    assert.deepEqual(await kernel.users.nproc('cone'), { limit: 2, used: 1 });
    for (const name of ['sudo', 'root', 'dot']) await go(kernel, name);
    await Promise.all([sudo, rooted.done, dotted.done]);
    assert.deepEqual(await kernel.users.nproc('cone'), { limit: 2, used: 0 });

    const switched = (...argv) => kernel.run(['switches', String(uid), ...argv], { cwd: '/' });
    await kernel.users.setNproc('cone', 1);
    assert.equal((await switched()).stdout, 'EAGAIN');
    assert.equal((await switched('effective')).stdout, 'EAGAIN 0');
    await kernel.users.setNproc('cone', 2);
    assert.equal((await switched()).stdout, '0');
  }
);

test(
  'a root program that becomes a user past the ceiling may go on but not exec, as on Linux',
  TIMEOUT,
  async (t) => {
    const { kernel, uid } = await started(t, {}, [...SMALL, 'wasix-python']);
    await kernel.users.setNproc('cone', 1);
    const late = () => kernel.run(['python3', '/srv/late.py', String(uid)], { cwd: '/' });
    assert.equal((await late()).stdout, `${uid}\nreplaced\n`);
    const other = await held(kernel, 'a');
    const r = await late();
    assert.equal(r.stdout, `${uid}\n`);
    assert.notEqual(r.status, 0);
    await go(kernel, 'a');
    await other.done;
    assert.equal((await late()).stdout, `${uid}\nreplaced\n`);
  }
);

test('a program cannot raise the ceiling, and only the page sets one', TIMEOUT, async (t) => {
  const { kernel } = await started(t, {}, [...SMALL, 'wasix-python']);
  await kernel.users.setNproc('cone', 1);
  const raise = await cone(kernel, ['python3', '/srv/raise.py']);
  assert.equal(raise.stdout, 'EAGAIN\n', raise.stderr);
  const rooted = await held(kernel, 'a');
  const prlimit = 'import resource; resource.setrlimit(resource.RLIMIT_NPROC, (99, 99))';
  await kernel.run(['python3', '-c', prlimit], { cwd: '/' });
  await refused(kernel);
  const find = await kernel.run(['bash', '-c', 'ls -a /; ls /nproc:* "/nproc:"'], { cwd: '/' });
  assert.doesNotMatch(find.stdout, /nproc/);
  await go(kernel, 'a');
  await rooted.done;

  for (const programs of [undefined, -1, 1.5, '5', Infinity, Number.NaN])
    await assert.rejects(kernel.users.setNproc('cone', programs), code('EINVAL'), String(programs));
  await assert.rejects(kernel.users.setNproc('root', 5), code('EPERM'));
  await assert.rejects(kernel.users.setNproc('nobody', 5), code('EPERM'));
  await assert.rejects(kernel.users.setNproc('who', 5), code('ENOENT'));
  assert.deepEqual(await kernel.users.nproc('cone'), { limit: 1, used: 0 });
  await kernel.users.setNproc('cone', 0);
  await refused(kernel);
  await kernel.users.setNproc('cone', null);
  assert.equal(await kernel.users.nproc('cone'), undefined);
  assert.equal((await cone(kernel, ['bash', '-c', 'true | true; echo $?'])).stdout, '0\n');
});

test("a kernel without users doesn't have the ceiling", TIMEOUT, async (t) => {
  const { kernel } = await started(t, { users: 'off' });
  assert.equal(kernel.supports('user-nproc'), false);
  await assert.rejects(kernel.users.setNproc('cone', 5), code('ENOTSUP'));
  await assert.rejects(kernel.users.nproc('cone'), code('ENOTSUP'));
});

test('a page whose worker is older refuses to set a ceiling', async (t) => {
  const sent = [];
  class OldWorker extends EventTarget {
    postMessage(message) {
      sent.push(message.op);
      const data = { id: message.id, result: true, capabilities: ['user-quota'] };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
    }
    terminate() {}
  }
  const before = [globalThis.Worker, globalThis.crossOriginIsolated];
  Object.assign(globalThis, { Worker: OldWorker, crossOriginIsolated: true });
  t.after(() => {
    [globalThis.Worker, globalThis.crossOriginIsolated] = before;
  });
  const kernel = await createKernel({ workerUrl: 'https://example.com/kernel-worker.js' });
  assert.equal(kernel.supports('user-nproc'), false);
  await assert.rejects(kernel.users.setNproc('cone', 5), code('ENOSYS'));
  await assert.rejects(kernel.users.nproc('cone'), code('ENOSYS'));
  assert.deepEqual(
    sent.filter((op) => op.startsWith('users-')),
    []
  );
});

test('starts of a user without a ceiling take no lock and read no count', TIMEOUT, async (t) => {
  const meta = new MemoryMeta();
  let reads = 0;
  const fresh = meta.fresh.bind(meta);
  meta.fresh = (paths) => {
    if (paths.includes(NPROC_KEY)) reads++;
    return fresh(paths);
  };
  const { first } = await tabs(t, meta);
  await first.users.add({ name: 'dot' });
  await first.users.setNproc('cone', 5);
  const { request } = navigator.locks;
  const asked = [];
  t.after(() => {
    navigator.locks.request = request;
  });
  navigator.locks.request = function (name, ...rest) {
    if (String(name).startsWith('slicc-nproc')) asked.push(name);
    return request.call(this, name, ...rest);
  };
  reads = 0;
  const script = ['bash', '-c', 'true; (exit 3); true | cat; echo $?'];
  for (const user of ['dot', 'root'])
    assert.equal((await first.run(script, { user, cwd: '/' })).stdout, '0\n');
  assert.deepEqual([asked, reads], [[], 0]);
  assert.equal(await first.users.nproc('dot'), undefined);
  await cone(first, ['true']);
  assert.ok(asked.length > 0 && reads > 0);
});

test('two tabs never pass the ceiling together and see the same count', TIMEOUT, async (t) => {
  const { first, open } = await tabs(t);
  const second = await open();
  await first.users.setNproc('cone', 3);
  for (const round of ['a', 'b', 'c']) {
    const starts = [];
    for (let i = 0; i < 6; i++)
      for (const kernel of [first, second])
        starts.push(
          held(kernel, round)
            .then((p) => p.done)
            .catch((err) => err.code)
        );
    const begun = await Promise.race([
      Promise.all(starts),
      (async () => {
        for (;;) {
          const [a, b] = [await first.users.nproc('cone'), await second.users.nproc('cone')];
          assert.ok(a.used <= 3 && b.used <= 3, JSON.stringify([a, b]));
          if (a.used === 3 && b.used === 3) return undefined;
        }
      })(),
    ]);
    assert.equal(begun, undefined);
    await assert.rejects(cone(second, ['true']), code('EAGAIN'));
    await go(first, round);
    const ends = await Promise.all(starts);
    assert.equal(ends.filter((end) => end === 'EAGAIN').length, 9);
    assert.equal(ends.filter((end) => end.status === 0).length, 3);
    for (const kernel of [first, second])
      assert.deepEqual(await kernel.users.nproc('cone'), { limit: 3, used: 0 });
  }
});

test(
  'a ceiling counts what already runs in each tab, and a lower one ends no program',
  TIMEOUT,
  async (t) => {
    const { first, open } = await tabs(t);
    const second = await open();
    const programs = [await held(first, 'a'), await held(second, 'b'), await held(second, 'c')];
    await first.users.setNproc('cone', 3);
    for (const kernel of [first, second]) {
      assert.deepEqual(await kernel.users.nproc('cone'), { limit: 3, used: 3 });
      await refused(kernel);
    }
    await second.users.setNproc('cone', 1);
    assert.deepEqual(await first.users.nproc('cone'), { limit: 1, used: 3 });
    await go(first, 'a');
    await go(first, 'b');
    await Promise.all([programs[0].done, programs[1].done]);
    assert.equal(programs[2].ended, false);
    await refused(first);
    await go(first, 'c');
    await programs[2].done;
    assert.equal((await cone(first, ['true'])).status, 0);
    await first.users.setNproc('cone', null);
    const more = [await held(first, 'd'), await held(second, 'd')];
    await first.users.setNproc('cone', 2);
    await refused(second);
    await go(first, 'd');
    await Promise.all(more.map((program) => program.done));
  }
);

test('a tab that opens later, or goes away, is counted', TIMEOUT, async (t) => {
  const { first, open, uid } = await tabs(t);
  await first.users.setNproc('cone', 1);
  const second = await open();
  void held(second, 'never').catch(() => undefined);
  while ((await first.users.nproc('cone')).used === 0);
  await refused(first);
  second.terminate();
  while ((await first.users.nproc('cone')).used > 0);
  assert.equal((await cone(first, ['true'])).status, 0);
  const third = await open();
  assert.deepEqual(await third.users.nproc('cone'), { limit: 1, used: 0 });
  assert.equal((await cone(third, ['bash', '-c', 'echo $UID'])).stdout, `${uid}\n`);
});

test('the ceiling outlives a restart and ends with the user', TIMEOUT, async (t) => {
  const meta = new MemoryMeta();
  const { kernel, uid } = await started(t, { meta });
  await kernel.users.setNproc('cone', 1);
  kernel.terminate();
  const next = await createNodeKernel({ root: kernel.root, meta });
  t.after(() => next.terminate());
  assert.deepEqual(await next.users.nproc('cone'), { limit: 1, used: 0 });
  const r = await cone(next, ['bash', '-c', '/usr/bin/true; :']);
  assert.match(r.stderr, /true: Resource temporarily unavailable/);
  await next.users.remove('cone');
  assert.deepEqual((await meta.fresh([NPROC_KEY]))[0].nproc.users, {});
  assert.notEqual((await next.users.add({ name: 'cone' })).uid, uid);
  assert.equal(await next.users.nproc('cone'), undefined);
});

test(
  'while a tab does not count programs, setting a ceiling fails and changes nothing',
  TIMEOUT,
  async (t) => {
    const { first, open } = await tabs(t);
    await open({ users: 'off' });
    await assert.rejects(first.users.setNproc('cone', 1), code('EBUSY'));
    assert.equal(await first.users.nproc('cone'), undefined);
    assert.equal((await cone(first, ['bash', '-c', '/usr/bin/true; echo $?'])).stdout, '0\n');
  }
);
