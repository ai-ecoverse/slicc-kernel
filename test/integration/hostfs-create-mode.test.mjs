import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { memoryHost } from './hostfs-memory-host.mjs';
import { hostfsProxy } from './hostfs-proxy.mjs';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 180_000 };
const MODES = [0o600, 0o640, 0o644, 0o666, 0o755, 0o444];

const JS = `const data = new TextEncoder().encode('data');
export default async function main(ctx) {
  const [, at, dir, mask] = ctx.argv;
  await ctx.umask(Number.parseInt(mask, 8));
  if (at === 'many')
    for (const mode of [${MODES}])
      for (const exclusive of [false, true]) {
        const how = { write: true, create: true, exclusive, mode };
        const name = (exclusive ? 'x-' : '-') + mode.toString(8);
        const file = await ctx.open(dir + '/js' + name, how);
        await file.write(0, data);
        await file.close();
        const sync = ctx.sync.open(dir + '/js-sync' + name, how);
        sync.write(0, data);
        sync.close();
      }
  if (at === 'cut') {
    const file = await ctx.open(dir, { read: true, write: true, create: true, mode: 0o444 });
    await file.write(0, data);
    await file.sync();
    await file.truncate(2);
    await file.write(2, data);
    await file.close();
  }
  if (at === 'over') {
    const file = await ctx.open(dir, { write: true, create: true, truncate: true, mode: 0o600 });
    await file.write(0, data);
    await file.close();
  }
  if (at === 'new')
    try {
      await (await ctx.open(dir, { write: true, create: true, exclusive: true, mode: 0o600 })).close();
    } catch (err) {
      await ctx.write(1, err.code);
    }
}`;

const PYTHON = `
import os, sys, threading
os.umask(int(sys.argv[2], 8))
os.chdir(sys.argv[1])
for mode in (${MODES}):
    fd = os.open('py-%o' % mode, os.O_CREAT | os.O_WRONLY, mode)
    os.write(fd, b'data')
    os.close(fd)
def threaded():
    with open('py-thread-666', 'w') as f: f.write('data')
thread = threading.Thread(target=threaded)
thread.start()
thread.join()
`;

const SHELL = `umask "$2"; cd "$1"
echo dat > sh-666; echo dat >> append-666; tee tee-666 < ../tool > /dev/null; touch touch-666
cp ../tool cp-755; cp ../secret cp-600; install -m 711 ../tool install-711; mktemp temp-600.XXXX > /dev/null`;

const HOSTS = [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
];

const COMPUTERS = [
  ['usual', {}, ['022', '077', '002']],
  ['private', { umask: 0o077 }, ['022']],
  ['older', { ignoresMode: true }, ['022', '077']],
];

const octal = (mode) => (mode & 0o7777).toString(8);
const modeOf = async (...path) => octal((await stat(join(...path))).mode);
const skipped = ({ blocking }) =>
  blocking === 'async' && typeof WebAssembly.Suspending !== 'function';

async function install(kernel, ...names) {
  for (const name of names) {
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
}

async function computer(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-create-mode-'));
  const proxy = await hostfsProxy({ folders: { project: dir }, ...options });
  t.after(async () => {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, fault: proxy.fault, grant: () => proxy.grant('project') };
}

async function booted(t, folders, options = {}, packages = ['wasm-bash', 'wasm-coreutils']) {
  const kernel = await createNodeKernel({
    users: 'enforce',
    ...options,
    hostfs: async (source) => folders[source].grant(),
  });
  t.after(() => kernel.terminate());
  await install(kernel, ...packages);
  await kernel.writeFile(
    '/node_modules/asker/package.json',
    JSON.stringify({ slicc: { commands: { asker: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/asker/main.mjs', JS);
  let user = {};
  if (options.users !== 'off') {
    await kernel.users.add({ name: 'worker' });
    user = { user: 'worker' };
  }
  const account = (await kernel.users.list()).find(({ name }) => name === 'worker');
  const ids = account ? { uid: String(account.uid), gid: String(account.gid) } : {};
  const mount = async (source, more = {}) => {
    await kernel.writeFile(`/mnt/${source}/.keep`, '');
    const target = `/mnt/${source}`;
    await kernel.mount({ type: 'hostfs', source, target, options: { ...ids, ...more } });
  };
  const run = async (...argv) => {
    const { status, stdout, stderr } = await kernel.run(argv, { cwd: '/', ...user });
    assert.deepEqual([argv[0], status, stderr], [argv[0], 0, '']);
    return stdout;
  };
  return { kernel, mount, run };
}

for (const users of ['enforce', 'off'])
  for (const [host, options] of HOSTS)
    test(`a new file in a linked folder has the mode its program asked for, less its umask, with users: '${users}'${host}`, {
      ...TIMEOUT,
      skip: skipped(options),
    }, async (t) => {
      const folders = {};
      for (const [name, how] of COMPUTERS) folders[name] = await computer(t, how);
      const packages = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];
      const { kernel, mount, run } = await booted(t, folders, { ...options, users }, packages);
      for (const [name, , umasks] of COMPUTERS) {
        const { dir } = folders[name];
        await writeFile(join(dir, 'tool'), 'data');
        await writeFile(join(dir, 'secret'), 'data');
        await chmod(join(dir, 'tool'), 0o755);
        await chmod(join(dir, 'secret'), 0o600);
        await mount(name);
        for (const umask of umasks) {
          await mkdir(join(dir, umask));
          await chmod(join(dir, umask), 0o777);
          const at = `/mnt/${name}/${umask}`;
          await run('bash', '-c', SHELL, 'bash', at, umask);
          await run('python3', '-c', PYTHON, at, umask);
          if (options.blocking !== 'async') await run('asker', 'many', at, umask);
          const wrong = [];
          const files = await readdir(join(dir, umask));
          for (const file of files) {
            const asked = Number.parseInt(/-(\d+)/.exec(file)[1], 8);
            const want = file.startsWith('install') ? asked : asked & ~Number.parseInt(umask, 8);
            const { mode, size } = await stat(join(dir, umask, file));
            if (octal(mode) !== octal(want) || size !== (/^(touch|temp)/.test(file) ? 0 : 4))
              wrong.push([file, octal(mode), octal(want), size]);
          }
          assert.deepEqual([name, umask, wrong], [name, umask, []]);
          assert.equal(files.length, options.blocking === 'async' ? 15 : 39);
        }
        for (const mode of MODES) {
          await kernel.writeFile(`/mnt/${name}/page-${mode}`, 'data', { mode });
          assert.equal(await modeOf(dir, `page-${mode}`), octal(mode), name);
        }
      }
    });

for (const [host, options] of HOSTS.slice(0, 2))
  test(
    `a file that is already in a linked folder keeps its mode when a program opens it to create it${host}`,
    TIMEOUT,
    async (t) => {
      const folder = await computer(t);
      const { mount, run } = await booted(t, { folder }, options);
      const modes = { sh: 0o755, js: 0o664, copy: 0o640, readonly: 0o444 };
      for (const [name, mode] of Object.entries(modes)) {
        await writeFile(join(folder.dir, name), 'what was there before');
        await chmod(join(folder.dir, name), mode);
      }
      await mount('folder');
      await run('bash', '-c', 'umask 077; cd /mnt/folder; echo dat > sh; cp sh copy');
      await run('asker', 'over', '/mnt/folder/js', '077');
      for (const [name, mode] of Object.entries(modes))
        assert.deepEqual([name, await modeOf(folder.dir, name)], [name, octal(mode)]);
      assert.equal(await readFile(join(folder.dir, 'sh'), 'utf8'), 'dat\n');
      assert.equal(await readFile(join(folder.dir, 'copy'), 'utf8'), 'dat\n');
      assert.equal(await readFile(join(folder.dir, 'js'), 'utf8'), 'data');
    }
  );

for (const [name, how] of [
  ['a computer', {}],
  ['a computer that cuts files itself', { capabilities: { ranges: true } }],
  ['Windows', { windows: true }],
  ['Windows that cuts files itself', { windows: true, capabilities: { ranges: true } }],
])
  test(
    `a program writes and cuts a file it created read-only in a linked folder on ${name}`,
    TIMEOUT,
    async (t) => {
      const folder = await computer(t, how);
      const { mount, run } = await booted(t, { folder }, { emscripten: 'kernel' });
      await mount('folder');
      await run('asker', 'cut', '/mnt/folder/file', '022');
      await run('bash', '-c', 'umask 277; echo dat > /mnt/folder/sh');
      assert.equal(await readFile(join(folder.dir, 'file'), 'utf8'), 'dadata');
      assert.equal(await readFile(join(folder.dir, 'sh'), 'utf8'), 'dat\n');
      assert.equal(await modeOf(folder.dir, 'file'), '444');
      assert.equal(await modeOf(folder.dir, 'sh'), how.windows ? '444' : '400');
    }
  );

test(
  'a computer that gives its files no other mode still gets new files, and any other failure to set the mode is reported',
  TIMEOUT,
  async (t) => {
    const folder = await computer(t, { ignoresMode: true });
    const { mount, run } = await booted(t, { folder });
    await mount('folder');
    for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) {
      folder.fault('setattr', code);
      assert.equal(await run('asker', 'new', `/mnt/folder/${code}`, '022'), '');
      assert.equal(await modeOf(folder.dir, code), '644');
    }
    folder.fault('setattr', 'EIO');
    assert.equal(await run('asker', 'new', '/mnt/folder/EIO', '022'), 'EIO');
    folder.fault('setattr');
    assert.equal(await run('asker', 'new', '/mnt/folder/fine', '022'), '');
    assert.equal(await modeOf(folder.dir, 'fine'), '600');
  }
);

const KNOWN = ['write', 'create', 'exclusive', 'truncate', 'owner'];

for (const [name, how, sent, changed] of [
  ['that takes a mode', {}, { first: [0o600], second: [0o600] }, []],
  [
    'that takes a mode for a checked create',
    { creates: true, fields: [...KNOWN, 'mode'] },
    { first: [0o600], second: [0o600] },
    [],
  ],
  [
    'that refuses one for a checked create',
    { creates: true, fields: KNOWN },
    { first: [0o600, undefined], second: [undefined] },
    [0o600],
  ],
])
  test(
    `a new file has its mode before anything is written to it, on a host ${name}`,
    TIMEOUT,
    async (t) => {
      const host = memoryHost(serveHostfsPort, how);
      t.after(() => host.close());
      const { mount, run } = await booted(t, { host }, { emscripten: 'kernel' });
      await mount('host');
      for (const file of ['first', 'second']) {
        await run('bash', '-c', `umask 077; echo dat > /mnt/host/${file}`);
        assert.equal(host.mode(file), '600');
        assert.equal(host.text(file), 'dat\n');
        const calls = host.calls.filter(({ path }) => path === file);
        const creates = calls.filter(({ op, exclusive }) => op === 'open' && exclusive);
        const modes = calls.filter(({ op, mode }) => op === 'setattr' && mode !== undefined);
        const asked = (some) => some.map(({ mode }) => mode);
        assert.deepEqual([asked(creates), asked(modes)], [sent[file], changed]);
        const parent = how.creates ? host.keyOf('') : undefined;
        assert.ok(creates.every((call) => call.parent === parent));
        const writes = calls.findIndex(
          ({ op, write, exclusive }) => op === 'open' && write && !exclusive
        );
        assert.ok(modes.every((call) => calls.indexOf(call) < writes));
      }
      assert.equal(host.held(), 0);
    }
  );

test(
  'a file that appears on the computer while it is created keeps its mode',
  TIMEOUT,
  async (t) => {
    const host = memoryHost(serveHostfsPort, { creates: true });
    t.after(() => host.close());
    const { kernel, mount, run } = await booted(t, { host });
    await mount('host');
    host.before('taken', () => host.write('taken', 'keep me'));
    assert.equal(await run('asker', 'new', '/mnt/host/taken', '022'), 'EEXIST');
    assert.equal(host.text('taken'), 'keep me');
    assert.equal(host.mode('taken'), '666');

    const config = (name) => `${name}/.config/pnpm/config.yaml`;
    host.before(config('raced'), () =>
      host.before(config('raced'), () => host.write(config('raced'), ''))
    );
    for (const name of ['alone', 'raced'])
      await kernel.users.add({ name, home: `/mnt/host/${name}`, umask: 0o077 });
    assert.equal(host.mode(config('alone')), '600');
    assert.equal(host.mode(config('raced')), '666');
    assert.notEqual(host.text(config('alone')), '');
    assert.equal(host.text(config('raced')), host.text(config('alone')));
    assert.equal(host.held(), 0);
  }
);

test(
  'under noother a new file has the mode asked for from the start, so a later chmod opens it to no one',
  TIMEOUT,
  async (t) => {
    const folder = await computer(t, { ignoresMode: true });
    const { mount, run } = await booted(t, { folder }, { emscripten: 'kernel' });
    await mount('folder', { noother: '' });
    await run('bash', '-c', 'umask 027; cd /mnt/folder; echo > shared; umask 022; echo > open');
    assert.equal(await modeOf(folder.dir, 'shared'), '640');
    assert.equal(await modeOf(folder.dir, 'open'), '644');
    await run('bash', '-c', 'chmod 660 /mnt/folder/shared');
    assert.equal(await modeOf(folder.dir, 'shared'), '660');
  }
);
