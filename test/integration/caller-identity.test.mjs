import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { ROOT, userCred } from '../../src/kernel/cred.ts';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { messageWasm } from './cf/message-wasm.mjs';

const PLACEHOLDER = 'dummy_placeholder_0123456789abcdef';
const USER = 81;
const SYSTEM = 82;
const ABSENT = 99;
const { signal } = new AbortController();

async function setup(t, options = {}) {
  const seen = { approve: [], cdp: [], sealedFetch: [], mounts: [] };
  const fs = new OpfsFs(memoryRoot());
  const l = new Launcher({
    fs,
    users: 'enforce',
    createWorker: () => assert.fail('no program may start'),
    approve: (req) => {
      seen.approve.push(req);
      return 'deny';
    },
    cdp: async (req) => {
      seen.cdp.push(req);
      throw new Error('mock');
    },
    sealedFetch: async (req) => {
      seen.sealedFetch.push(req);
      throw new Error('mock');
    },
    processMounts: (req) => {
      seen.mounts.push(req);
      return false;
    },
    ...options,
  });
  t.after(() => l.unmountAll());
  await l.prepare();
  l.setPlaceholders([PLACEHOLDER]);
  const { uid, gid } = await l.users.add({ name: 'worker', groups: ['sudo'] });
  const groups = [gid, (await l.users.groups()).find((group) => group.name === 'sudo').gid];
  const creds = { [USER]: userCred(uid, gid, groups), [SYSTEM]: ROOT };
  const enter = (pid) => {
    l.jobs.add(pid, undefined, () => undefined);
    l.creds.set(pid, { cred: () => creds[pid], dumpable: () => true });
    l.described.set(pid, { argv: ['mock'], tty: null, started: 0 });
  };
  for (const pid of [USER, SYSTEM]) enter(pid);
  return { l, fs, seen, creds, uid, gid };
}

const code = (work) =>
  Promise.resolve()
    .then(work)
    .then(
      (answer) => answer?.errno ?? (answer?.done ? 'done' : 'answered'),
      (err) => err.code ?? err.message
    );

const calls = {
  approve: (l, pid) => l.sudo(pid, { op: 'proc-sudo', args: ['-v'], cwd: '/' }, signal, 'none'),
  cdp: (l, pid) =>
    l
      .loopbackFor(pid)
      .fetch({ url: 'http://127.0.0.1:9222/json/list', method: 'GET', headers: [], signal }, 9222),
  sealedFetch: (l, pid) =>
    l.httpFor(pid).syscall({
      op: 'net-request',
      url: 'https://api.test/',
      method: 'GET',
      headers: [['authorization', `Bearer ${PLACEHOLDER}`]],
    }),
  mounts: (l, pid) =>
    l.processMount(
      pid,
      { source: 'none', target: '/m', type: 'tmpfs', flags: 0, data: '' },
      signal
    ),
};

const caller = (from) => ({ pid: from.pid, uid: from.uid });

test('a hook gets the uid and pid of the calling process, for a user and for root', async (t) => {
  const { l, seen, uid } = await setup(t);
  assert.equal(await code(() => calls.approve(l, USER)), 'EACCES');
  assert.equal(await code(() => calls.approve(l, SYSTEM)), 'done');
  assert.deepEqual(seen.approve.map(caller), [{ pid: USER, uid }]);
  for (const pid of [USER, SYSTEM]) {
    await code(() => calls.cdp(l, pid));
    await code(() => calls.sealedFetch(l, pid));
    assert.equal(await code(() => calls.mounts(l, pid)), 'EPERM');
  }
  const both = [
    { pid: USER, uid },
    { pid: SYSTEM, uid: 0 },
  ];
  assert.deepEqual(
    seen.cdp.map((req) => caller(req.stamp)),
    both
  );
  assert.deepEqual(
    seen.sealedFetch.map((req) => caller(req.caller)),
    both
  );
  assert.deepEqual(
    seen.mounts.map((req) => req.pid),
    [USER, SYSTEM]
  );
});

test('a call without a known caller fails with ESRCH and reaches no hook', async (t) => {
  const { l, seen } = await setup(t);
  assert.throws(() => l.credOf(ABSENT), { code: 'ESRCH' });
  for (const [name, call] of Object.entries(calls))
    assert.deepEqual([name, await code(() => call(l, ABSENT))], [name, 'ESRCH']);
  l.creds.delete(USER);
  for (const [name, call] of Object.entries(calls))
    assert.deepEqual([name, await code(() => call(l, USER))], [name, 'ESRCH']);
  for (const work of [
    () => l.crontab(USER, { op: 'proc-crontab', action: 'list' }),
    () => l.visudo(USER, { op: 'proc-visudo' }),
    () => l.processUmount(USER, '/m', 0),
    () => l.watchSource(USER).open('/tmp', false),
    () => l.forker(USER, { cwd: '/' })({}, new FdTable()),
  ]) {
    assert.equal(await code(work), 'ESRCH', String(work));
  }
  assert.deepEqual(seen, { approve: [], cdp: [], sealedFetch: [], mounts: [] });
  assert.deepEqual(
    l.list().map((entry) => entry.pid),
    [SYSTEM]
  );
});

test('a start uses the credentials its caller had when it asked, and is refused without a known caller', async (t) => {
  const { l, fs, creds, uid } = await setup(t);
  await fs.writeFile('/tool.wasm', messageWasm('mock').head);
  await l.fs.chmod('/tool.wasm', 0o755);
  const started = t.mock.method(l, 'start', (req) => ({
    pid: 90,
    cred: () => req.cred,
    exited: Promise.resolve(0),
    onState() {},
  }));
  const file = '/tool.wasm';
  const spawn = (pid, fds = new FdTable()) =>
    l.spawner(pid, assert.fail, {})({ file, argv: [file], cwd: '/', env: {} }, fds);
  for (const later of [
    () => l.creds.delete(USER),
    () => {
      creds[USER] = userCred(4242, 4242);
    },
  ]) {
    l.creds.set(USER, { cred: () => creds[USER], dumpable: () => true });
    const running = spawn(USER);
    later();
    await running;
    const { cred } = started.mock.calls.at(-1).arguments[0];
    assert.deepEqual([cred.ruid, cred.euid, cred.suid], [uid, uid, uid]);
  }
  const before = started.mock.callCount();
  const fds = new FdTable();
  const closed = t.mock.method(fds, 'closeAll');
  await assert.rejects(spawn(ABSENT, fds), { code: 'ESRCH' });
  assert.equal(closed.mock.callCount(), 1);
  assert.equal(started.mock.callCount(), before);
});

test('mount and umount need a known caller before and after the policy answers, and change nothing without one', async (t) => {
  const asked = [];
  const granted = [];
  let answering = () => undefined;
  const { l, uid } = await setup(t, {
    processMounts: async ({ op, pid }) => {
      asked.push([op, pid]);
      answering();
      return true;
    },
    hostfs: async (source) => {
      granted.push(source);
      throw Object.assign(new Error('mock'), { code: 'EACCES' });
    },
  });
  for (const [path, owner] of [
    ['/kept', uid],
    ['/user', uid],
    ['/root-only', 0],
  ]) {
    await l.fs.mkdir(path);
    await l.fs.chown(path, { uid: owner, gid: owner, follow: true });
  }
  const mount = (pid, target, type) =>
    code(() => l.processMount(pid, { source: 'mock', target, type, flags: 0, data: '' }, signal));
  const umount = (pid, target) => code(() => l.processUmount(pid, target, 0));
  const table = () =>
    l.mounts.listed().map(({ target, type, source }) => ({ target, type, source }));
  const calls = () => [asked.splice(0), granted.splice(0)];

  assert.equal(await mount(USER, '/kept', 'tmpfs'), 'answered');
  assert.deepEqual(calls(), [[['mount', USER]], []]);
  const before = table();
  assert.ok(before.some(({ target }) => target === '/kept'));

  for (const type of ['tmpfs', 'hostfs']) assert.equal(await mount(ABSENT, '/user', type), 'ESRCH');
  assert.equal(await umount(ABSENT, '/kept'), 'ESRCH');
  assert.deepEqual(calls(), [[], []]);
  assert.deepEqual(table(), before);

  const known = l.creds.get(USER);
  answering = () => l.creds.delete(USER);
  for (const type of ['tmpfs', 'hostfs']) {
    assert.equal(await mount(USER, '/user', type), 'ESRCH');
    assert.deepEqual(calls(), [[['mount', USER]], []]);
    l.creds.set(USER, known);
  }
  assert.equal(await umount(USER, '/kept'), 'ESRCH');
  assert.deepEqual(calls(), [[['umount', USER]], []]);
  assert.deepEqual(table(), before);
  l.creds.set(USER, known);
  answering = () => undefined;

  assert.equal(await mount(USER, '/root-only', 'tmpfs'), 'EPERM');
  assert.equal(await mount(USER, '/user', 'hostfs'), 'answered');
  assert.deepEqual(granted.splice(0), ['mock']);
  assert.equal(await umount(USER, '/user'), 'answered');
  assert.deepEqual(table(), before);
  assert.equal(await umount(USER, '/kept'), 'answered');
  assert.equal(await mount(SYSTEM, '/root-only', 'tmpfs'), 'answered');
  assert.deepEqual(asked.splice(0), [
    ['mount', USER],
    ['mount', USER],
    ['umount', USER],
    ['umount', USER],
    ['mount', SYSTEM],
  ]);
  const targets = table().map(({ target }) => target);
  assert.deepEqual([targets.includes('/kept'), targets.includes('/root-only')], [false, true]);
});

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixtures = new URL('fixtures/', import.meta.url);

async function install(kernel, base, at) {
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`${at}/${relative(fileURLToPath(base), file)}`, await readFile(file));
  }
}

const JS = `export default async function main(ctx) {
  await ctx.fetch('http://127.0.0.1:9222/json/list').catch(() => undefined);
  await ctx.sudo(['-v']);
  await ctx.write(1, String(ctx.pid));
}`;

const PYTHON = `
import os, socket
s = socket.create_connection(('127.0.0.1', 9222))
s.sendall(b'GET /json/list HTTP/1.1\\r\\nHost: 127.0.0.1:9222\\r\\nConnection: close\\r\\n\\r\\n')
s.recv(100)
print(os.getpid(), end='')
`;

for (const [host, options] of [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
]) {
  test(`through the public API, each kind of program reaches a hook as the user it runs as${host}`, {
    timeout: 120_000,
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const seen = { approve: [], cdp: [], mounts: [] };
    const kernel = await createNodeKernel({
      users: 'enforce',
      approve: (req) => {
        seen.approve.push(caller(req));
        return 'deny';
      },
      cdp: async ({ stamp }) => {
        seen.cdp.push(caller(stamp));
        throw new Error('mock');
      },
      processMounts: ({ pid }) => {
        seen.mounts.push(pid);
        return false;
      },
      ...options,
    });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python'])
      await install(kernel, new URL(`${name}/`, modules), `/node_modules/@ai-ecoverse/${name}`);
    await install(kernel, new URL('mounttest/', fixtures), '/node_modules/mounttest');
    await kernel.writeFile(
      '/node_modules/asker/package.json',
      JSON.stringify({ slicc: { commands: { asker: { abi: 'js', module: 'main.mjs' } } } })
    );
    await kernel.writeFile('/node_modules/asker/main.mjs', JS);
    const { uid } = await kernel.users.add({ name: 'worker', groups: ['sudo'] });
    const scripted = options.blocking !== 'async';
    for (const [user, expected] of [
      ['worker', uid],
      ['root', 0],
    ]) {
      for (const calls of Object.values(seen)) calls.length = 0;
      const run = async (...argv) => {
        const r = await kernel.run(argv, { cwd: '/tmp', user });
        return r.stdout;
      };
      const python = { pid: Number(await run('python3', '-c', PYTHON)), uid: expected };
      const js = scripted ? { pid: Number(await run('asker')), uid: expected } : undefined;
      assert.deepEqual(seen.cdp, js ? [python, js] : [python]);
      assert.deepEqual(seen.approve, js && user !== 'root' ? [js] : []);
      const shell = await run(
        'bash',
        '-c',
        '( id -u ); mounttest mount none /tmp tmpfs 0 "" 2>/dev/null & echo $!; wait $!'
      );
      const [forked, mounter] = shell
        .trim()
        .split('\n')
        .map(Number)
        .sort((a, b) => a - b);
      assert.deepEqual([forked, seen.mounts], [expected, [mounter]]);
    }
  });
}
