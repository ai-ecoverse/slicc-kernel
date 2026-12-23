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

const REPLACER = `export default async function main(ctx) {
  const [, way, how, ...pairs] = ctx.argv;
  const fs = way === 'sync' ? ctx.sync.fs : ctx.fs;
  const make = { hard: 'link', soft: 'symlink' }[how];
  try {
    for (let i = 0; i < pairs.length; i += 2) {
      const [from, link] = pairs.slice(i);
      if (make) {
        const taken = await (async () => fs[make](from, link))().then(() => 'made', (e) => e.code);
        if (taken !== 'EEXIST') throw Object.assign(new Error(taken), { code: taken });
        await fs[make](from, link + '.new');
      }
      await fs.rename(make ? link + '.new' : from, link);
    }
  } catch (e) {
    await ctx.write(2, e.code);
    return 1;
  }
}`;

const REPLACE = `import os, sys, threading
where, how, *paths = sys.argv[1:]
make = {'hard': os.link, 'soft': os.symlink}.get(how)
failed = []
def work():
    try:
        for source, link in zip(paths[::2], paths[1::2]):
            if make:
                try:
                    make(source, link)
                    failed.append('made')
                except FileExistsError: pass
                make(source, link + '.new')
            os.replace(link + '.new' if make else source, link)
    except OSError as e: failed.append(e)
if where == 'thread':
    t = threading.Thread(target=work); t.start(); t.join()
else: work()
sys.exit(1 if failed else 0)`;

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
const each = (argv) => ({
  file: [...argv, 'file'],
  soft: [...argv, 'soft'],
  hard: [...argv, 'hard'],
  together: true,
});
const RM = {
  packages: ['wasm-coreutils'],
  argv: ['rm'],
  replace: { file: ['mv', '-T'], soft: ['ln', '-sfn'], hard: ['ln', '-fn'] },
};
const python = (where, script) => ({
  packages: ['wasix-python'],
  argv: ['python3', '-c', script],
  replace: each(['python3', '-c', REPLACE, where]),
});
const PYTHON = python('main', UNLINK);
const PYTHON_THREAD = python('thread', THREAD);
const js = (way, replacer) => ({
  packages: [],
  argv: ['unlinker', way],
  replace: replacer && each(['replacer', replacer]),
});

const ROUTES = [
  ['Emscripten with its glue', RM, {}],
  ["Emscripten with emscripten: 'kernel'", RM, KERNEL],
  ['Emscripten in the async host', RM, ASYNC],
  ['WASIX', PYTHON, {}],
  ['a WASIX pthread', PYTHON_THREAD, {}],
  ['WASIX in the async host', PYTHON, ASYNC],
  ['JS fs.unlink', js('unlink', 'async'), {}],
  ['JS fs.rm', js('rm'), {}],
  ['JS sync.fs.unlink', js('sync.unlink', 'sync'), {}],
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
  await program(kernel, 'replacer', REPLACER);
  await program(kernel, 'renames', RENAMES);
  const cone = options.users === 'off' ? {} : await kernel.users.add({ name: 'cone' });
  const owner = cone.uid ? { uid: `${cone.uid}`, gid: `${cone.gid}` } : {};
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
  return { kernel, admin, connect, state, owner };
}

const shown = ({ status, stdout, stderr }) => ({ status, stdout, stderr });

const callers = (users) => {
  const user = users === 'off' ? {} : { user: 'cone' };
  return [
    ['restricted user', { sudo: false, ...user }],
    ['tagged user', { tag: 'agent', ...user }],
    ['restricted root', { sudo: false }],
    ['tagged root', { tag: 'agent' }],
  ];
};

for (const [route, { packages, argv }, options] of ROUTES) {
  test(`a tagged or restricted process removes its own symlink wherever it points, and nothing it may not: ${route}`, {
    timeout: 120_000,
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const { admin, connect, state } = await boot(t, packages, options);
    await admin.fs.mkdir('/srv/shut', { recursive: true });
    await admin.fs.symlink('/etc', '/srv/shut/etc');
    await admin.fs.symlink('/etc', '/srv/via');
    const before = await state();
    for (const [who, limits] of callers(options.users)) {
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

for (const [route, { packages, replace }, options] of ROUTES.filter(([, r]) => r.replace)) {
  test(`a tagged or restricted process replaces its own symlink wherever it points, with a file, a symlink or a hard link, and nothing it may not: ${route.replace('unlink', 'rename')}`, {
    timeout: 120_000,
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const { kernel, admin, connect, state, owner } = await boot(t, packages, options);
    await admin.fs.mkdir('/srv/shut', { recursive: true });
    await admin.fs.mkdir('/mnt/t', { recursive: true });
    await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/t', options: owner });
    const kept = ['/srv/shut/etc', '/tmp/theirs'];
    for (const link of kept) await admin.fs.symlink('/etc', link);
    await admin.fs.symlink('/etc', '/srv/via');
    const before = await state();
    for (const [who, limits] of callers(options.users)) {
      const client = await connect(limits);
      const { fs } = client;
      const home = limits.user ? '/home/cone' : '/root';
      const run = async (how, pairs, cwd) => {
        const calls = replace.together ? [pairs.flat()] : pairs;
        const ran = [];
        for (const call of calls)
          ran.push(shown(await client.run([...replace[how], ...call], { cwd })));
        return ran.find(({ status }) => status !== 0) ?? ran.at(-1);
      };
      for (const [how, dir] of [
        ['file', home],
        ['soft', home],
        ['hard', '/mnt/t'],
      ]) {
        const soft = how === 'soft';
        for (const name of NAMES) {
          await fs.symlink(TARGETS[name], `${dir}/${name}`);
          if (!soft) await fs.writeFile(`${dir}/new-${name}`, name);
        }
        const pairs = NAMES.map((name) => [soft ? '/tmp' : `new-${name}`, name]);
        assert.deepEqual([who, how, await run(how, pairs, dir)], [who, how, DONE]);
        for (const name of NAMES) {
          const link = `${dir}/${name}`;
          const now = soft ? await fs.readlink(link) : await fs.readText(link);
          assert.deepEqual([who, how, name, now], [who, how, name, soft ? '/tmp' : name]);
          assert.equal((await fs.lstat(link)).isSymbolicLink, soft);
          await fs.rm(link);
          await fs.rm(`${dir}/new-${name}`, { force: true });
        }
      }
      if (options.users === 'off') continue;
      const shut = limits.user && options.users !== 'report' ? kept : [];
      for (const to of ['/etc/crontab', '/srv/via/crontab', `${SPOOL}/root`, ...shut]) {
        await fs.writeFile(`${home}/new`, 'x');
        for (const [how, from] of [
          ['file', 'new'],
          ['soft', '/tmp'],
        ])
          assert.deepEqual(
            [who, how, to, (await run(how, [[from, to]], home)).status],
            [who, how, to, 1]
          );
      }
    }
    for (const link of kept) assert.equal(await admin.fs.readlink(link), '/etc');
    assert.deepEqual(await state(), before);
  });
}

test('mv without -T replaces a link to /etc/crontab and moves into a link to /etc, as for an untagged process, so a user is refused there', async (t) => {
  const { connect, state } = await boot(t, ['wasm-bash', 'wasm-coreutils']);
  const before = await state();
  const script = [
    'ln -s /etc/crontab tab; echo x > new; mv new tab; echo "$? $(cat tab)"',
    'ln -s /etc l; echo y > new; mv new l 2>&1; echo "$? $(readlink l) $(cat new)"',
    'rm tab l new',
  ].join('\n');
  const stdout = "0 x\nmv: cannot create regular file 'l/new': Permission denied\n1 /etc y\n";
  for (const limits of [{}, { tag: 'agent' }, { sudo: false }]) {
    const client = await connect({ user: 'cone', ...limits });
    const ran = await client.run(['bash', '-c', script], { cwd: '/home/cone' });
    assert.deepEqual([limits, shown(ran)], [limits, { ...DONE, stdout }]);
  }
  assert.deepEqual(await state(), before);
});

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
