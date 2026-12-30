import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { attachKernel, createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { linkHost } from './hostfs-link-host.mjs';
import { namedRoot, namedStore } from './named-root.mjs';
import { installPrograms, stepped } from './opened-file.mjs';

const TOP = '/srv/work';
const LISTED = [TOP, '/mnt', '/usr', '/bin', '/etc', '/node_modules'];
const TIMEOUT = { timeout: 600_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const IDLE_MS = 200;
const SOON_MS = 40;
const CHANGES = /create|update|move |write|open|setattr|mkdir|AccessHandle/;

const KEEP = `
const text = (bytes) => new TextDecoder().decode(bytes);
export default async (ctx) => {
  const names = (await ctx.fs.readdir('.')).filter((name) => /^(new|tmp)/.test(name));
  for (const name of names.length > 0 ? names : ['new']) {
    let file;
    try { file = await ctx.open(name, { read: true }); } catch (err) {
      await ctx.write(1, String(err.code ?? err));
      continue;
    }
    let got = '';
    for (let tries = 0; tries < 60 && !got; tries++) {
      got = text(await file.read(0, 100).catch(() => new Uint8Array(0)));
      if (!got) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await ctx.write(1, 'kept ' + got);
  }
};`;

const python = (code) => ['python3', '-c', `import os\n${code}`];
const PRIVATE = {
  'os.open() with mode 600': python(`
fd = os.open('new', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
os.write(fd, b'mine')
os.close(fd)`),
  'os.open() with mode 600 in a thread, while another one makes calls': python(`
import threading
def make():
    fd = os.open('new', os.O_WRONLY | os.O_CREAT, 0o600)
    os.write(fd, b'mine')
    os.close(fd)
one = threading.Thread(target=make)
one.start()
while one.is_alive(): os.stat('.')`),
  'mkstemp()': python(`
import tempfile
fd, path = tempfile.mkstemp(dir='.')
os.write(fd, b'mine')
os.close(fd)
os.rename(path, 'new')`),
  'os.mkdir() with mode 700': python(`
os.mkdir('dir', 0o700)
with open('dir/new', 'w') as f: f.write('mine')`),
  'sysopen() in Perl with mode 600': [
    'perl',
    '-e',
    "use Fcntl; sysopen(F, 'new', O_WRONLY | O_CREAT | O_EXCL, 0600); syswrite F, 'mine'; close F",
  ],
};
const DEFAULT = {
  'open() in Python': python("f = open('new', 'w'); f.write('all'); f.close()"),
  'open() in Perl': ['perl', '-e', "open(F, '>', 'new'); print F 'all'; close F"],
};
const ENTER = 'cd dir 2> /dev/null && echo entered; ls dir 2> /dev/null && echo listed';

async function started(t, { options = {}, peer = false } = {}) {
  const disk = namedStore();
  const meta = new MemoryMeta();
  const state = { step: async () => {} };
  const step = (label) => state.step(label);
  const users = { users: 'enforce', ranged: true, onDenial: () => {} };
  if (peer) setTestRootChannel(`slicc-kernel-dirs:asked-${crypto.randomUUID()}`);
  const plain = async () => {};
  const root = (by = step) => ({
    ...{ root: namedRoot(disk, by), meta: stepped(meta, by) },
    ...users,
  });
  const kernel = await createNodeKernel({ ...root(), ...options });
  t.after(() => kernel.terminate());
  await installPrograms(kernel, ['wasix-python', 'wasix-perl']);
  const slicc = { commands: { keep: { abi: 'js', module: 'main.mjs' } } };
  await kernel.writeFile(
    '/node_modules/keep/package.json',
    JSON.stringify({ name: 'keep', slicc })
  );
  await kernel.writeFile('/node_modules/keep/main.mjs', KEEP);
  for (const name of ['cone', 'guest']) await kernel.users.add({ name });
  await kernel.run(['mkdir', '-p', '-m', '777', TOP], { cwd: '/' });
  const other = peer ? await createNodeKernel(root()) : kernel;
  if (peer) t.after(() => other.terminate());
  setTestRootChannel(undefined);
  const cone = await attachKernel(await kernel.connect({ user: 'cone' }));
  const guest = await attachKernel(await other.connect({ user: 'guest', folders: LISTED }));
  const again = () => createNodeKernel(root(plain));
  return { kernel, other, meta, state, cone, guest, again };
}

let runs = 0;
async function between(
  { state, cone, meta },
  argv,
  act,
  at,
  { where = TOP, idleMs = IDLE_MS } = {}
) {
  const dir = `${where}/r${runs++}`;
  await cone.run(['mkdir', '-m', '777', dir], { cwd: '/' });
  let steps = 0;
  let changed = true;
  const reached = Promise.withResolvers();
  const go = Promise.withResolvers();
  let seen = 0;
  state.step = async (label) => {
    if (!`${label} `.includes(dir)) return;
    const stops = changed && steps < at;
    changed = CHANGES.test(label);
    if (stops && ++steps === at) {
      reached.resolve(true);
      await go.promise;
    } else if (steps === at) seen++;
  };
  const making = cone.run(argv, { cwd: dir });
  const stopped = await Promise.race([reached.promise, making.then(() => false)]);
  if (!stopped) return { over: true, made: await making };
  const [record] = await meta.get([`${dir}/new`]);
  const acting = act(dir);
  let done = false;
  void acting.finally(() => {
    done = true;
  });
  for (let idle = 0, last = -1, n = 0; !done && idle < idleMs / 5 && n < 600; n++) {
    await sleep(5);
    idle = seen > 0 && seen === last ? idle + 1 : 0;
    last = seen;
  }
  go.resolve();
  const [made, said] = await Promise.all([making, acting]);
  state.step = async () => {};
  assert.deepEqual([made.status, made.stderr], [0, '']);
  return { dir, said, steps, record };
}

async function everyStep(state, argv, act, check, how) {
  let orders = 0;
  for (let at = 1; at < 200; at++) {
    const got = await between(state, argv, act, at, how);
    if (got.over) break;
    orders++;
    await check(got, at);
  }
  assert.ok(orders > 2, `${orders} orders`);
}

const LATER = python(`
import time
try: f = open('new')
except OSError as err: print(type(err).__name__)
else:
    text = ''
    for i in range(80):
        f.seek(0)
        text = f.read()
        if text: break
        time.sleep(.01)
    print('kept', text)`);
const REFUSED = /mine|kept|entered|listed/;
const reads = (guest) => ({
  'reads it': async (dir) => (await guest.run(['cat', 'new'], { cwd: dir })).stdout,
  'opens it and reads later': async (dir) => (await guest.run(['keep'], { cwd: dir })).stdout,
  'enters its folder': async (dir) => (await guest.run(['bash', '-c', ENTER], { cwd: dir })).stdout,
});

for (const [what, argv] of Object.entries(PRIVATE))
  test(
    `${what} makes what nobody else can read from the start, whatever step another user acts at`,
    TIMEOUT,
    async (t) => {
      const state = await started(t);
      const folder = what.includes('mkdir');
      const acts = Object.entries(reads(state.guest));
      for (const [how, act] of acts.filter(([name]) => name.includes('folder') === folder))
        await everyStep(state, argv, act, ({ said }, at) => {
          assert.doesNotMatch(said, REFUSED, `${how} at step ${at}`);
        });
    }
  );

for (const [what, argv] of Object.entries(PRIVATE))
  test(
    `nobody else gets at what ${what} makes right before its mode is stored, also when that is the first thing its program makes`,
    TIMEOUT,
    async (t) => {
      const { cone, guest, meta } = await started(t);
      const [first, later] = ['first', 'later'].map((name) => `${TOP}/${name}`);
      const folder = what.includes('mkdir');
      const look = async (cwd) => {
        const script = folder ? ENTER : 'for f in new tmp*; do : < $f && echo opened; done';
        return (await guest.run(['bash', '-c', script], { cwd })).stdout;
      };
      const said = [];
      const update = meta.update.bind(meta);
      meta.update = async (path, change) => {
        const [row] = await meta.get([path]);
        const mine = said.length === 0 && path.startsWith(`${later}/`);
        if (mine && [0o600, 0o700].includes(change(row)?.mode)) said.push(await look(later));
        return update(path, change);
      };
      for (const cwd of [first, later]) {
        await cone.run(['mkdir', '-m', '777', cwd], { cwd: '/' });
        const made = await cone.run(argv, { cwd });
        assert.deepEqual([made.status, made.stderr], [0, '']);
      }
      assert.deepEqual(said, ['']);
      const [name, mode, seen] = folder ? ['dir', '755', 'entered\n'] : ['new', '644', 'opened\n'];
      assert.equal((await cone.run(['chmod', mode, name], { cwd: later })).status, 0);
      assert.equal(await look(later), seen);
    }
  );

for (const [what, argv] of Object.entries(DEFAULT))
  test(
    `${what} makes a file that another user can open at every step, like a lock file or in make -j`,
    TIMEOUT,
    async (t) => {
      const state = await started(t);
      const { cone, guest } = state;
      const how = { idleMs: SOON_MS };
      const open = reads(guest)['opens it and reads later'];
      const check = ({ said }, at) => assert.match(said, /^(ENOENT|kept (all)?)$/, `at step ${at}`);
      await everyStep(state, argv, open, check, how);
      const mine = (dir) => cone.run(['cat', 'new'], { cwd: dir });
      await everyStep(state, argv, mine, ({ said }) => assert.doesNotMatch(said.stderr, /denied/));
    }
  );

for (const [where, options] of [
  ['the default host', undefined],
  ['the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
])
  test(`a new file with the default mode is open to others while its program only waits: ${where}`, {
    ...TIMEOUT,
    skip: options?.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending' : false,
  }, async (t) => {
    const { cone, guest } = await started(t, { options });
    await cone.run(['mkdir', '-m', '777', `${TOP}/waits`], { cwd: '/' });
    const cwd = `${TOP}/waits`;
    const waits = python(
      "import time\nfd = os.open('new', os.O_CREAT | os.O_WRONLY, 0o666)\ntime.sleep(3)"
    );
    let over = false;
    const running = cone.run(waits, { cwd }).finally(() => {
      over = true;
    });
    let said;
    for (let tries = 0; tries < 100 && !over; tries++) {
      said = await guest.run(['stat', '-c', '%a', 'new'], { cwd });
      if (said.status === 0) break;
      await sleep(20);
    }
    assert.equal(said.stdout, '644\n');
    const read = await guest.run(['cat', 'new'], { cwd });
    assert.deepEqual([read.status, read.stderr, over], [0, '', false]);
    await running;
  });

test(
  'with another tab open, a file that Python makes with mode 600 is closed there from the start too, and one with the default mode is open in the end',
  TIMEOUT,
  async (t) => {
    const state = await started(t, { peer: true });
    const { guest, cone } = state;
    const act = reads(guest)['opens it and reads later'];
    const name = 'os.open() with mode 600';
    await everyStep(state, PRIVATE[name], act, ({ said, record }, at) => {
      assert.doesNotMatch(said, record ? REFUSED : /mine/, `at step ${at}`);
    });
    await everyStep(state, DEFAULT['open() in Python'], act, async ({ dir }) => {
      const { stdout } = await cone.run(['stat', '-c', '%a', 'new'], { cwd: dir });
      assert.equal(stdout, '644\n');
      assert.match(await act(dir), /^kept all/);
    });
  }
);

test('on the async (JSPI) host, a file that Python makes with mode 600 is closed from the start', {
  ...TIMEOUT,
  skip: JSPI ? false : 'this Node has no WebAssembly.Suspending',
}, async (t) => {
  const state = await started(t, { options: { emscripten: 'kernel', blocking: 'async' } });
  const act = async (dir) => (await state.guest.run(LATER, { cwd: dir })).stdout;
  await everyStep(
    state,
    PRIVATE['os.open() with mode 600'],
    act,
    ({ said }, at) => {
      assert.doesNotMatch(said, REFUSED, `at step ${at}`);
    },
    { idleMs: 1200 }
  );
  await everyStep(state, DEFAULT['open() in Python'], act, async ({ dir }) => {
    assert.match(await act(dir), /^kept all/);
  });
});

test(
  'in a linked folder, a file that Python makes with mode 600 is closed to other users from the start',
  TIMEOUT,
  async (t) => {
    let state;
    const serve = (port, transport) =>
      serveHostfsPort(port, {
        ...transport,
        call: async (op, body) => {
          await state?.state.step(`${op} /mnt/p/${body?.path ?? ''}`);
          return transport.call(op, body);
        },
      });
    const host = linkHost(t, serve);
    fs.chmodSync(host.top, 0o777);
    state = await started(t, { options: { hostfs: host.connect } });
    const { kernel, guest } = state;
    await kernel.run(['mkdir', '-p', '/mnt/p'], { cwd: '/' });
    const options = { uid: '1000', gid: '1000' };
    await kernel.mount({ type: 'hostfs', source: 'p', target: '/mnt/p', options });
    const check = ({ said }, at) => assert.doesNotMatch(said, REFUSED, `at step ${at}`);
    const argv = PRIVATE['os.open() with mode 600'];
    for (const how of ['reads it', 'opens it and reads later'])
      await everyStep(state, argv, reads(guest)[how], check, { where: '/mnt/p' });
  }
);

for (const [who, peer] of [
  ['the only kernel', false],
  ['a kernel beside another one', true],
])
  test(
    `a file with the default mode is open to others when its program is killed while it makes the file, or right after: ${who}`,
    TIMEOUT,
    async (t) => {
      const { state, cone, guest } = await started(t, { peer });
      const script = `python3 -c "open('new', 'w').close(); print('made', flush=True); import time; time.sleep(9)" & echo $! > ../pid; wait`;
      const kill = ['bash', '-c', `kill -9 $(cat ${TOP}/pid)`];
      let killed = 0;
      for (let at = 1; at < 20; at++) {
        const dir = `${TOP}/k${at}`;
        await cone.run(['mkdir', '-m', '777', dir], { cwd: '/' });
        const reached = Promise.withResolvers();
        const go = Promise.withResolvers();
        let steps = 0;
        state.step = async (label) => {
          if (!`${label} `.includes(`${dir}/new `) || ++steps !== at) return;
          reached.resolve(true);
          await go.promise;
        };
        const running = cone.run(['bash', '-c', script], {
          cwd: dir,
          onStdout: () => reached.resolve(false),
        });
        const stopped = await reached.promise;
        const { status, stderr } = await cone.run(kill, { cwd: '/' });
        assert.deepEqual([status, stderr], [0, '']);
        go.resolve();
        await running;
        state.step = async () => {};
        const { stdout } = await cone.run(['ls', dir], { cwd: '/' });
        if (stdout !== '') {
          const read = await guest.run(['cat', `${dir}/new`], { cwd: '/' });
          assert.deepEqual([read.status, read.stderr], [0, ''], `killed at step ${at}`);
          killed++;
        }
        if (!stopped) break;
      }
      assert.ok(killed > 2, `${killed} files`);
    }
  );

for (const [who, peer, closed] of [
  ['the only kernel', false, '644 0\n'],
  ['a kernel beside another one', true, '600 0\n'],
])
  for (const [what, argv, left] of [
    ['the default mode', DEFAULT['open() in Python'], closed],
    ['mode 600', PRIVATE['os.open() with mode 600'], closed],
  ])
    test(
      `a file that a program makes with ${what} is empty after a crash before its next call, and has the mode that was stored: ${who}`,
      TIMEOUT,
      async (t) => {
        const { kernel, other, meta, state, cone, again } = await started(t, { peer });
        const dir = `${TOP}/crash`;
        await cone.run(['mkdir', '-m', '777', dir], { cwd: '/' });
        const reached = Promise.withResolvers();
        state.step = async (label) => {
          if (!`${label} `.includes(`${dir}/new `)) return;
          const [record] = await meta.get([`${dir}/new`]);
          if (!record) return;
          reached.resolve();
          await new Promise(() => {});
        };
        cone.run(argv, { cwd: dir }).catch(() => {});
        await reached.promise;
        other.terminate();
        kernel.terminate();
        const next = await again();
        t.after(() => next.terminate());
        const { stdout } = await next.run(['stat', '-c', '%a %s', `${dir}/new`], { cwd: '/' });
        assert.equal(stdout, left);
      }
    );
