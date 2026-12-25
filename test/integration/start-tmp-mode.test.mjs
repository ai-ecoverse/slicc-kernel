import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { MemoryMeta, openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryCaStore, writeCaFile } from '../../src/kernel/net/network.ts';
import { indexedDbCaStore, realmCa } from '../../src/kernel/net/realm-ca.ts';
import { smallDisk } from './full-disk.mjs';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const WRITES = new Set([
  'update',
  'updateDurably',
  'quietly',
  'updateMany',
  'move',
  'moveIfVacant',
  'remove',
  'removeFile',
]);

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`;
    await kernel.writeFile(path, await readFile(file));
  }
}

function refusing(meta, refused) {
  return new Proxy(meta, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function') return value;
      if (!WRITES.has(name)) return value.bind(target);
      return async () => {
        refused.push(name);
        throw Object.assign(new Error('no room for metadata'), { code: 'ENOSPC' });
      };
    },
  });
}

async function onDisk(t, options = {}) {
  const { root = memoryRoot(), meta = new MemoryMeta(), ...rest } = options;
  const warnings = [];
  t.mock.method(console, 'warn', (text) => warnings.push(text));
  const start = async (store = meta) => {
    const kernel = await createNodeKernel({ root, meta: store, ...rest });
    t.after(() => kernel.terminate());
    return kernel;
  };
  const tmp = async () => {
    const [entry] = await meta.get(['/tmp']);
    return { uid: entry?.uid, mode: entry?.mode };
  };
  const setTmp = (fields) => meta.update('/tmp', () => ({ path: '/tmp', ...fields }));
  return { root, meta, warnings, start, tmp, setTmp };
}

for (const [what, before, warned] of [
  ['1777', { uid: 0, gid: 0, mode: 0o1777 }, 0],
  ['1703, which root and others can use', { uid: 0, gid: 0, mode: 0o1703 }, 0],
  ['755, which others cannot write', { uid: 0, gid: 0, mode: 0o755 }, 1],
  ['777, which is not sticky', { uid: 0, gid: 0, mode: 0o777 }, 1],
  ['stored without an owner', { mode: 0o755 }, 1],
]) {
  test(`a kernel starts with every metadata write refused and removes a file: /tmp ${what}`, async (t) => {
    const { meta, warnings, start, tmp, setTmp } = await onDisk(t);
    const first = await start();
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(first, name);
    await first.writeFile('/work/old', 'x');
    first.terminate();
    (await start()).terminate();
    await setTmp(before);

    const refused = [];
    const kernel = await start(refusing(meta, refused));
    assert.equal(warnings.length, warned, warnings.join('\n'));
    for (const text of warnings)
      assert.match(text, /the (mode|owner) of \/tmp could not be stored, .*no room for metadata/);
    assert.equal(refused.length, warned);
    assert.deepEqual(await tmp(), { uid: before.uid, mode: before.mode });
    assert.deepEqual(
      await kernel.run(['bash', '-c', 'rm /work/old && ! test -e /work/old && echo gone']),
      { status: 0, stdout: 'gone\n', stderr: '' }
    );
  });
}

test('a start leaves the mode of a /tmp that root and others can use, and sets any other to 1777', async (t) => {
  const { warnings, start, tmp, setTmp } = await onDisk(t);
  (await start()).terminate();
  for (const [uid, mode, after] of [
    [0, 0o1777, 0o1777],
    [0, 0o1773, 0o1773],
    [0, 0o1703, 0o1703],
    [0, 0o777, 0o1777],
    [0, 0o1775, 0o1777],
    [0, 0o1776, 0o1777],
    [0, 0o1577, 0o1777],
    [0, 0o1677, 0o1777],
    [1000, 0o1703, 0o1777],
    [undefined, 0o1703, 0o1777],
  ]) {
    await setTmp({ ...(uid === undefined ? {} : { uid, gid: uid }), mode });
    (await start()).terminate();
    assert.deepEqual(await tmp(), { uid: uid ?? 0, mode: after }, `${uid} ${mode.toString(8)}`);
  }
  assert.deepEqual(warnings, []);
});

for (const [path, fields] of [
  ['/node_modules', undefined],
  ['/usr/local', undefined],
  ['/root', { mode: 0o700 }],
]) {
  test(`a kernel starts with every metadata write refused and removes a file: ${path} has no owner`, async (t) => {
    const { meta, warnings, start } = await onDisk(t);
    const first = await start();
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(first, name);
    await first.writeFile('/work/old', 'x');
    first.terminate();
    (await start()).terminate();
    await meta.update(path, () => fields && { path, ...fields });

    const kernel = await start(refusing(meta, []));
    assert.deepEqual(
      await kernel.run(['bash', '-c', 'rm /work/old && ! test -e /work/old && echo gone']),
      { status: 0, stdout: 'gone\n', stderr: '' }
    );
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.match(warnings[0], /the owner of \S+ could not be stored, .*no room for metadata/);
    assert.ok(warnings[0].includes(`owner of ${path} could`));
    kernel.terminate();

    (await start()).terminate();
    assert.equal((await meta.get([path]))[0]?.uid, 0);
    assert.equal(warnings.length, 1);
  });
}

for (const users of ['enforce', 'report', 'off']) {
  test(`the first start, with every metadata write refused, reaches a shell where rm works, and the next one makes /root private (users: ${users})`, async (t) => {
    const { meta, warnings, start } = await onDisk(t, { users });
    const modeOf = async (path) => (await meta.get([path]))[0]?.mode;
    const kernel = await start(refusing(meta, []));
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await kernel.writeFile('/work/old', 'x');
    const remove = 'cd && pwd && rm /work/old && ! test -e /work/old && echo gone';
    assert.deepEqual(await kernel.run(['bash', '-c', remove]), {
      status: 0,
      stdout: '/root\ngone\n',
      stderr: '',
    });
    assert.equal(await modeOf('/root'), undefined);
    assert.equal(new Set(warnings).size, warnings.length, warnings.join('\n'));
    assert.ok(warnings.some((text) => text.includes('the mode of /root could not be stored')));
    kernel.terminate();

    warnings.length = 0;
    (await start()).terminate();
    assert.equal(await modeOf('/root'), 0o700);
    if (users !== 'off') {
      assert.equal(await modeOf('/tmp'), 0o1777);
      assert.equal(await modeOf('/etc/sudoers'), 0o440);
      assert.equal(await modeOf('/etc/sudoers.d'), 0o750);
    }
    assert.deepEqual(warnings, []);
  });
}

test('a start keeps a mode of /root that was stored, and leaves the target of a linked /root alone', async (t) => {
  const { meta, warnings, start } = await onDisk(t);
  const first = await start();
  await first.chmod('/root', 0o755);
  first.terminate();
  (await start()).terminate();
  assert.equal((await meta.get(['/root']))[0]?.mode, 0o755);

  const linked = await onDisk(t);
  await linked.root.getDirectoryHandle('elsewhere', { create: true });
  await linked.meta.update('/root', () => ({ path: '/root', link: '/elsewhere', dir: '/' }));
  (await linked.start()).terminate();
  assert.equal((await linked.meta.get(['/elsewhere']))[0]?.mode, undefined);
  assert.deepEqual(warnings, []);
});

const HOMES = [
  { name: 'cone', umask: 0o077 },
  { name: 'scoop-a', homeGroup: 'users' },
];

async function addHomes(kernel) {
  for (const home of HOMES) await kernel.users.add(home);
}

async function withUsers(t, options) {
  const made = await onDisk(t, options);
  const first = await made.start();
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(first, name);
  await first.writeFile('/etc/sudoers.d/root', 'NOPASSWD root (ALL) Cmnd *\n', { mode: 0o440 });
  await addHomes(first);
  return { ...made, first };
}

async function settled(kernel) {
  await kernel.run(['bash', '-c', ':']);
  await new Promise((resolve) => setTimeout(resolve, 50));
  kernel.terminate();
}

test('an unchanged start writes no metadata, also with homes to add and a user with a ceiling', async (t) => {
  const { meta, start, first } = await withUsers(t);
  await settled(first);
  await settled(await start());
  const written = [];
  const unchanged = async () => {
    const before = await meta.all();
    const kernel = await start(refusing(meta, written));
    await addHomes(kernel);
    await settled(kernel);
    assert.deepEqual(await meta.all(), before);
    assert.deepEqual(written, []);
  };
  await unchanged();

  const limited = await start();
  await limited.users.setQuota('cone', 1_000_000);
  await settled(limited);
  await settled(await start());
  await unchanged();
});

test('chown to the owner a file already has stores nothing, and to another it does', async (t) => {
  const { meta, first } = await withUsers(t);
  const chown = async (who) => {
    const [before] = await meta.get(['/work/f']);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await first.run(['chown', who, '/work/f'])).status, 0);
    const [after] = await meta.get(['/work/f']);
    return after !== before;
  };
  await first.writeFile('/work/f', 'x');
  assert.equal(await chown('cone:cone'), true);
  assert.equal(await chown('cone:cone'), false);
  assert.equal(await chown('cone:users'), true);
  assert.equal(await chown('root:users'), true);
  assert.equal(await chown('root:users'), false);
});

test('modes and owners that cannot be stored hold while the kernel runs, with the umask of a user', async (t) => {
  const { meta, warnings, start, first } = await withUsers(t);
  await first.writeFile('/home/cone/old', 'x');
  first.terminate();
  (await start()).terminate();
  const lost = ['/tmp', '/etc/sudoers', '/var/spool/cron/crontabs', '/home/cone'];
  for (const path of lost) await meta.update(path, () => undefined);

  const kernel = await start(refusing(meta, []));
  await kernel.users.add(HOMES[0]);
  const stat = ['stat', '-c', '%n %a %U', ...lost, '/home/cone/old'];
  assert.deepEqual((await kernel.run(stat)).stdout.trim().split('\n'), [
    '/tmp 1777 root',
    '/etc/sudoers 440 root',
    '/var/spool/cron/crontabs 700 root',
    '/home/cone 700 cone',
    '/home/cone/old 644 cone',
  ]);
  const cone = await kernel.run(['bash', '-c', 'umask; ls /home/cone; cat /etc/sudoers'], {
    user: 'cone',
  });
  assert.equal(cone.stdout, '0077\nold\n');
  assert.match(cone.stderr, /sudoers: Permission denied/);
  const other = await kernel.run(['ls', '/home/cone'], { user: 'scoop-a' });
  assert.match(other.stderr, /Permission denied/);
  assert.deepEqual(await meta.get(lost), [undefined, undefined, undefined, undefined]);
  assert.ok(warnings.some((text) => text.includes('the owner of /home/cone could not')));
  kernel.terminate();

  (await start()).terminate();
  assert.equal((await meta.get(['/tmp']))[0]?.mode, 0o1777);
});

test('the umask of a user holds even when its home cannot be finished', async (t) => {
  const { meta, start, first } = await withUsers(t);
  first.terminate();
  (await start()).terminate();
  const kernel = await start();
  await kernel.run(['rm', '-r', '/home/cone/.config']);
  kernel.terminate();
  const full = await start(refusing(meta, []));
  await assert.rejects(full.users.add(HOMES[0]), { code: 'ENOSPC' });
  assert.equal((await full.run(['bash', '-c', 'umask'], { user: 'cone' })).stdout, '0077\n');
});

test('while /root cannot be made private, only root starts programs, until it can', async (t) => {
  const { meta, start, first } = await withUsers(t);
  first.terminate();
  (await start()).terminate();
  await meta.update('/root', () => undefined);
  let full = true;
  const refuse = refusing(meta, []);
  const store = new Proxy(meta, {
    get: (target, name) => {
      const value = (full ? refuse : target)[name];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const kernel = await start(store);
  const root = (script) => kernel.run(['bash', '-c', script]);
  assert.equal((await root('stat -c %a /root')).stdout, '700\n');
  await assert.rejects(kernel.run(['ls', '/'], { user: 'cone' }), {
    code: 'EACCES',
    message: /only root may run programs/,
  });
  const other = await root('sudo -u cone touch /tmp/ran; test -e /tmp/ran || echo no');
  assert.equal(other.stdout, 'no\n');
  await kernel.writeFile('/work/old', 'x');
  assert.equal((await root('rm /work/old && echo gone')).stdout, 'gone\n');
  assert.equal((await meta.get(['/root']))[0], undefined);

  full = false;
  const again = await kernel.run(['id', '-un'], { user: 'cone' });
  assert.deepEqual(again, { status: 0, stdout: 'cone\n', stderr: '' });
  assert.equal((await meta.get(['/root']))[0]?.mode, 0o700);
});

test('root removes the files of a user with a ceiling while every metadata write is refused', async (t) => {
  const { meta, start, first } = await withUsers(t);
  await first.users.add({ name: 'plain' });
  await first.users.setQuota('plain', 10_000);
  await first.writeFile('/home/plain/f', 'x'.repeat(4000));
  await first.writeFile('/home/plain/kept', 'x'.repeat(1000));
  await settled(first);
  await settled(await start());
  let full = true;
  const refuse = refusing(meta, []);
  const store = new Proxy(meta, {
    get: (target, name) => {
      const value = (full ? refuse : target)[name];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const kernel = await start(store);
  const rm = 'rm /home/plain/f && test ! -e /home/plain/f && echo gone';
  assert.deepEqual(await kernel.run(['bash', '-c', rm]), {
    status: 0,
    stdout: 'gone\n',
    stderr: '',
  });
  full = false;
  const files = await kernel.run([
    'bash',
    '-c',
    'cat /home/plain/kept /home/plain/.config/pnpm/config.yaml | wc -c',
  ]);
  assert.deepEqual(await kernel.users.quota('plain'), {
    limit: 10_000,
    used: Number(files.stdout),
  });
});

test('records of files that are gone do not stop a refused start, nor reach new files there', async (t) => {
  const { meta, start, first } = await withUsers(t);
  first.terminate();
  (await start()).terminate();
  const stale = { path: '/work/again', uid: 1000, gid: 1000, mode: 0o4777 };
  await meta.update('/work/again', () => stale);
  const kernel = await start(refusing(meta, []));
  await kernel.writeFile('/work/again', 'x');
  const { stdout } = await kernel.run(['stat', '-c', '%a %U', '/work/again']);
  assert.equal(stdout, '644 root\n');
  assert.deepEqual((await meta.get(['/work/again']))[0], stale);
});

function filling(meta) {
  const refuse = refusing(meta, []);
  const state = { full: true };
  const store = new Proxy(meta, {
    get: (target, name) => {
      if (typeof target[name] !== 'function') return target[name];
      return (...args) => (state.full ? refuse : target)[name](...args);
    },
  });
  return { state, store };
}

for (const [kind, open] of [
  ['in memory', async () => new MemoryMeta()],
  ['in IndexedDB', () => openMeta(`rm-${crypto.randomUUID()}`, indexedDB)],
]) {
  test(`rm of what has metadata of its own succeeds while no metadata can be written, and leaves none behind (${kind})`, async (t) => {
    const { meta, start, first } = await withUsers(t, { meta: await open() });
    const make =
      'umask 077; mkdir -p /work/d/e; for f in a d/b d/e/c; do echo x > /work/$f; done; chown cone /work/a';
    assert.equal((await first.run(['bash', '-c', make])).stderr, '');
    await settled(first);
    await settled(await start());
    const { state, store } = filling(meta);
    const kernel = await start(store);
    const run = async (script) => {
      const { status, stdout, stderr } = await kernel.run(['bash', '-c', script]);
      return `${status} ${stdout}${stderr}`;
    };
    assert.equal(await run('rm /work/a && rm -r /work/d && ls -A /work'), '0 ');
    await kernel.writeFile('/work/a', 'y');
    assert.equal(await run('stat -c "%a %U" /work/a'), '0 644 root\n');
    state.full = false;
    assert.equal(await run('mkdir /work/d && stat -c "%a %U" /work/d'), '0 755 root\n');
    await settled(kernel);
    const again = await start();
    const stat = await again.run(['stat', '-c', '%a %U', '/work/a', '/work/d']);
    assert.equal(stat.stdout, '644 root\n755 root\n');
    assert.deepEqual(await meta.under('/work/d/e'), []);
  });
}

for (const [kind, open] of [
  ['in memory', async () => new MemoryMeta()],
  ['in IndexedDB', () => openMeta(`ino-${crypto.randomUUID()}`, indexedDB)],
]) {
  test(`a file made again at a name whose removal was refused never has the number of the file renamed from it (${kind})`, async (t) => {
    const { meta, start, first } = await withUsers(t, { meta: await open() });
    const make =
      'mkdir -p /work/d; for f in a d/a; do echo old > /work/$f; mv /work/$f /work/$f.was; echo new > /work/$f; done; mv /work/d/a.was /work/da';
    assert.equal((await first.run(['bash', '-c', make])).stderr, '');
    await settled(first);
    const { state, store } = filling(meta);
    state.full = false;
    const kernel = await start(store);
    const run = async (script, on = kernel) => {
      const { status, stdout, stderr } = await on.run(['bash', '-c', script]);
      return `${status} ${stdout}${stderr}`;
    };
    const pairs = [
      ['/work/a', '/work/a.was'],
      ['/work/d/a', '/work/da'],
    ];
    const distinct = async (on, step, some = pairs) => {
      for (const pair of some) {
        const { stdout } = await on.run(['stat', '-c', '%i', ...pair]);
        const [one, two] = stdout.trim().split('\n');
        assert.ok(one && two && one !== two, `${step}: ${pair} are ${one} and ${two}`);
      }
    };
    const again = async (step) => {
      for (const pair of pairs) {
        await kernel.writeFile(pair[0], 'again\n');
        await distinct(kernel, step, [pair]);
      }
    };
    await distinct(kernel, 'before');

    state.full = true;
    for (const step of ['removed', 'removed twice']) {
      assert.equal(await run('rm /work/a && rm -r /work/d'), '0 ');
      await again(step);
    }
    state.full = false;
    assert.equal(await run('touch /work/other; chmod 600 /work/other'), '0 ');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await distinct(kernel, 'stored again');
    assert.equal(await run('rm /work/a && rm -r /work/d'), '0 ');
    await again('removed with a store');
    assert.equal(await run('cp /work/a.was /work/a && cat /work/a'), '0 old\n');
    await settled(kernel);
    await distinct(await start(), 'started again');
  });
}

test('rm of a link that only the refused metadata holds still fails, and the link stays', async (t) => {
  const { meta, start, first } = await withUsers(t);
  await first.writeFile('/work/f', 'x');
  await first.run(['ln', '-s', '/work/f', '/work/ln']);
  await settled(first);
  await settled(await start());
  const kernel = await start(refusing(meta, []));
  const { stdout, stderr } = await kernel.run(['bash', '-c', 'rm /work/ln; readlink /work/ln']);
  assert.match(stderr, /cannot remove '\/work\/ln': No space left on device/);
  assert.equal(stdout, '/work/f\n');
});

test('the certificate file is written only when its certificate changes', async () => {
  const fs = new OpfsFs(memoryRoot());
  let writes = 0;
  const counting = new Proxy(fs, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function') return value;
      if (name === 'writeFile' || name === 'mkdir') writes++;
      return value.bind(target);
    },
  });
  const store = memoryCaStore();
  const put = (ca) => writeCaFile(counting, ca, undefined);
  await put(() => realmCa('kernel', store));
  assert.ok(writes > 0);
  writes = 0;
  await put(() => realmCa('kernel', store));
  assert.equal(writes, 0);
  await put(() => realmCa('kernel', memoryCaStore()));
  assert.ok(writes > 0);
});

test('a certificate authority that cannot be stored is still used', {
  timeout: 10_000,
}, async (t) => {
  const { put } = IDBObjectStore.prototype;
  t.mock.method(IDBObjectStore.prototype, 'put', function (...args) {
    const request = put.apply(this, args);
    this.transaction.abort();
    return request;
  });
  const ca = await realmCa('kernel', indexedDbCaStore(`ca-${crypto.randomUUID()}`));
  assert.match(ca.pem, /BEGIN CERTIFICATE/);
});

test('a start on a full disk goes on, and the next one makes what is missing', async (t) => {
  const disk = smallDisk();
  const { warnings, start, first } = await withUsers(t, { root: disk.root });
  await first.writeFile('/work/big', 'x'.repeat(10_000));
  await first.run(['bash', '-c', 'rm -r /tmp /etc /root']);
  await settled(first);
  disk.leave(0);
  const kernel = await start();
  assert.ok(warnings.some((text) => text.includes('/etc could not be made')));
  await assert.rejects(kernel.run(['ls', '/'], { user: 65534 }), { code: 'EACCES' });
  const gone = await kernel.run(['bash', '-c', 'rm /work/big && echo gone'], { cwd: '/' });
  assert.deepEqual(gone, { status: 0, stdout: 'gone\n', stderr: '' });
  kernel.terminate();

  const next = await start();
  const stat = await next.run(['stat', '-c', '%a', '/tmp', '/root', '/etc/passwd', '/etc/sudoers']);
  assert.equal(stat.stdout, '1777\n700\n644\n440\n');
  assert.match(await next.run(['cat', '/etc/passwd']).then((r) => r.stdout), /^root:/);
});

test('an account file that did not fit is not left behind empty', async (t) => {
  const disk = smallDisk();
  const { start } = await onDisk(t, { root: disk.root });
  disk.leave(20);
  (await start()).terminate();
  disk.leave(100_000);
  const kernel = await start();
  assert.deepEqual(
    (await kernel.users.list()).map(({ name }) => name),
    ['root', 'nobody']
  );
  assert.match(String(Buffer.from(await kernel.readFile('/etc/passwd'))), /^root:/);
});
