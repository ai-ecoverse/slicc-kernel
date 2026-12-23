import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const SPOOL = '/var/spool/cron/crontabs';
const TARGETS = {
  etc: '/etc',
  top: '/',
  spool: '/var/spool/cron',
  tab: '/etc/crontab',
  chain: 'etc',
  root: '/root',
  passwd: '/etc/passwd',
};
const NAMES = Object.keys(TARGETS).reverse();
const DONE = { status: 0, stdout: '', stderr: '' };

const UNLINKER = `export default async function main(ctx) {
  const [, way, ...paths] = ctx.argv;
  const fs = way.startsWith('sync.') ? ctx.sync.fs : ctx.fs;
  try {
    for (const path of paths) await fs[way.replace('sync.', '')](path);
  } catch (e) {
    await ctx.write(2, e.code);
    return 1;
  }
}`;

const RENAMES = `export default async function main(ctx) {
  for (const from of ctx.argv.slice(1)) {
    const code = await ctx.fs.rename(from, '/root/taken').then(() => 'moved', (e) => e.code);
    await ctx.write(1, from + ' ' + code + '\\n');
  }
}`;

const UNLINK = 'import os, sys\nfor p in sys.argv[1:]: os.unlink(p)';
const THREAD = `import os, sys, threading
failed = []
def work():
    try:
        for p in sys.argv[1:]: os.unlink(p)
    except OSError as e: failed.append(e)
t = threading.Thread(target=work); t.start(); t.join()
sys.exit(1 if failed else 0)`;

const KERNEL = { emscripten: 'kernel' };
const ASYNC = { emscripten: 'kernel', blocking: 'async' };
const RM = { packages: ['wasm-coreutils'], argv: ['rm'] };
const PYTHON = { packages: ['wasix-python'], argv: ['python3', '-c', UNLINK] };
const PYTHON_THREAD = { packages: ['wasix-python'], argv: ['python3', '-c', THREAD] };
const js = (way) => ({ packages: [], argv: ['unlinker', way] });

const ROUTES = [
  ['Emscripten with its glue', RM, {}],
  ["Emscripten with emscripten: 'kernel'", RM, KERNEL],
  ['Emscripten in the async host', RM, ASYNC],
  ['WASIX', PYTHON, {}],
  ['a WASIX pthread', PYTHON_THREAD, {}],
  ['WASIX in the async host', PYTHON, ASYNC],
  ['JS fs.unlink', js('unlink'), {}],
  ['JS fs.rm', js('rm'), {}],
  ['JS sync.fs.unlink', js('sync.unlink'), {}],
  ["Emscripten with its glue, users: 'report'", RM, { users: 'report', onDenial: () => {} }],
  ["Emscripten with its glue, a control with users: 'off'", RM, { users: 'off' }],
];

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

async function program(kernel, name, source) {
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(`/node_modules/${name}/main.mjs`, source);
}

async function boot(t, packages, options = {}) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  await program(kernel, 'unlinker', UNLINKER);
  await program(kernel, 'renames', RENAMES);
  if (options.users !== 'off') await kernel.users.add({ name: 'cone' });
  const connect = async (limits) => attachKernel(await kernel.connect(limits));
  const admin = await connect({});
  await admin.fs.writeFile('/etc/crontab', '# kept\n');
  await admin.fs.mkdir(SPOOL, { recursive: true });
  await admin.fs.writeFile(`${SPOOL}/root`, '# kept too\n');
  const state = async () => [
    await admin.fs.readText('/etc/crontab'),
    await admin.fs.readText(`${SPOOL}/root`),
    await admin.fs.readText('/etc/passwd').catch((e) => e.code),
    (await admin.fs.readdir('/')).sort(),
    (await admin.fs.readdir('/etc')).sort(),
  ];
  return { admin, connect, state };
}

const shown = ({ status, stdout, stderr }) => ({ status, stdout, stderr });

for (const [route, { packages, argv }, options] of ROUTES) {
  test(`a tagged or restricted process removes its own symlink wherever it points, and nothing it may not: ${route}`, {
    timeout: 120_000,
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const { admin, connect, state } = await boot(t, packages, options);
    const user = options.users === 'off' ? {} : { user: 'cone' };
    await admin.fs.mkdir('/srv/shut', { recursive: true });
    await admin.fs.symlink('/etc', '/srv/shut/etc');
    await admin.fs.symlink('/etc', '/srv/via');
    const before = await state();
    for (const [who, limits] of [
      ['restricted user', { sudo: false, ...user }],
      ['tagged user', { tag: 'agent', ...user }],
      ['restricted root', { sudo: false }],
      ['tagged root', { tag: 'agent' }],
    ]) {
      const client = await connect(limits);
      const dir = limits.user ? '/home/cone' : '/root';
      for (const name of NAMES) await client.fs.symlink(TARGETS[name], `${dir}/${name}`);
      const removed = await client.run([...argv, ...NAMES], { cwd: dir });
      assert.deepEqual([who, shown(removed)], [who, DONE]);
      const left = (await client.fs.readdir(dir)).filter((name) => NAMES.includes(name));
      assert.deepEqual([who, left], [who, []]);
      if (options.users === 'off') continue;
      for (const path of ['/etc/crontab', '/srv/via/crontab', `${SPOOL}/root`]) {
        const refused = await client.run([...argv, path], { cwd: dir });
        assert.deepEqual([who, path, refused.status], [who, path, 1]);
      }
      if (!limits.user || options.users === 'report') continue;
      const shut = await client.run([...argv, '/srv/shut/etc'], { cwd: dir });
      assert.deepEqual([who, shut.status], [who, 1]);
    }
    assert.equal(await admin.fs.readlink('/srv/shut/etc'), '/etc');
    assert.deepEqual(await state(), before);
  });
}

test('a tagged root moves its own symlink to /etc, or removes it with rm -r, and still cannot rename /etc or a cron path, by name or through the link', async (t) => {
  const { connect, state } = await boot(t, ['wasm-bash', 'wasm-coreutils']);
  const before = await state();
  const client = await connect({ tag: 'agent' });
  const script = [
    'ln -s /etc l; ln -s /var/spool/cron s',
    'mv l m; echo "$? $(readlink m)"',
    'rmdir m 2>&1',
    'mv m/ taken 2>&1',
    'renames /etc /root/m/crontab /var/spool /root/s/crontabs',
    'rm -r m s; echo $?; ls',
  ].join('\n');
  const ran = await client.run(['bash', '-c', script], { cwd: '/root' });
  const lines = [
    '0 /etc',
    "rmdir: failed to remove 'm': Not a directory",
    "mv: cannot move 'm/' to 'taken': Not a directory",
    '/etc EACCES',
    '/root/m/crontab EACCES',
    '/var/spool EACCES',
    '/root/s/crontabs EACCES',
    '0',
  ];
  assert.deepEqual(shown(ran), { ...DONE, stdout: `${lines.join('\n')}\n` });
  assert.deepEqual(await state(), before);
});
