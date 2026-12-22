import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { hostfsProxy } from './hostfs-proxy.mjs';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 120_000 };
const HOST_MODES = {
  '': 0o755,
  note: 0o644,
  open: 0o666,
  tool: 0o755,
  sub: 0o777,
  'sub/in': 0o604,
};

const JS = `export default async function main(ctx) {
  const [, at] = ctx.argv;
  const said = [];
  const tried = async (work) => said.push(await work().catch((err) => err.code));
  for (const name of ['', '/note', '/sub', '/sub/in'])
    await tried(async () => ((await ctx.fs.stat(at + name)).mode & 0o777).toString(8));
  await tried(async () => (await ctx.fs.readFile(at + '/note'), 'read'));
  await tried(async () => (await ctx.fs.readdir(at + '/sub'), 'listed'));
  await ctx.write(1, said.join(' '));
}`;

const PYTHON = `
import errno, os, sys
at = sys.argv[1]
said = []
def tried(work):
    try: said.append(work())
    except OSError as e: said.append(errno.errorcode[e.errno])
for name in ('', '/note', '/sub', '/sub/in'):
    tried(lambda: format(os.stat(at + name).st_mode & 0o777, 'o'))
def read():
    os.close(os.open(at + '/note', os.O_RDONLY))
    return 'read'
def listed():
    os.listdir(at + '/sub')
    return 'listed'
tried(read)
tried(listed)
print(*said, end='')
`;

const SHELL = `
at=$1; said=
for name in '' /note /sub /sub/in; do said="$said $(stat -c %a "$at$name" 2>/dev/null || echo EACCES)"; done
{ read -r _ < "$at/note"; } 2>/dev/null && said="$said read" || said="$said EACCES"
ls "$at/sub" >/dev/null 2>&1 && said="$said listed" || said="$said EACCES"
echo -n $said
`;

const REOPEN = `
import errno, os, sys
fd = os.open(sys.argv[1], os.O_RDONLY)
os.setgroups([])
os.setgid(int(sys.argv[2]))
os.setuid(int(sys.argv[2]))
try:
    os.open('/dev/fd/%d' % fd, os.O_RDONLY)
    print('read', end='')
except OSError as e:
    print(errno.errorcode[e.errno], end='')
`;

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

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-noother-'));
  await mkdir(join(dir, 'sub'));
  for (const name of ['note', 'open', 'sub/in']) await writeFile(join(dir, name), 'seed\n');
  await writeFile(join(dir, 'tool'), '#!/bin/bash\necho ran\n');
  await symlink('note', join(dir, 'link'));
  for (const [name, mode] of Object.entries(HOST_MODES)) await chmod(join(dir, name), mode);
  const proxy = await hostfsProxy({ folders: { project: dir } });
  t.after(async () => {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, hostfs: async (source, { readonly }) => proxy.grant(source, readonly) };
}

async function booted(t, host, options = {}, packages = []) {
  const kernel = await createNodeKernel({ users: 'enforce', hostfs: host?.hostfs, ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils', ...packages);
  await kernel.writeFile(
    '/node_modules/asker/package.json',
    JSON.stringify({ slicc: { commands: { asker: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/asker/main.mjs', JS);
  for (const name of ['shut', 'plain']) await kernel.writeFile(`/mnt/${name}/.keep`, '');
  await kernel.users.add({ name: 'worker' });
  await kernel.users.add({ name: 'mate', groups: ['worker'] });
  await kernel.users.add({ name: 'stranger' });
  const accounts = await kernel.users.list();
  const { uid, gid } = accounts.find(({ name }) => name === 'worker');
  const run = async (user, ...argv) => {
    const { status, stdout, stderr } = await kernel.run(argv, { cwd: '/', user });
    return { status, stdout, stderr };
  };
  return {
    kernel,
    run,
    ids: { uid: String(uid), gid: String(gid) },
    stranger: accounts.find(({ name }) => name === 'stranger').uid,
  };
}

const mountOf = (kernel, type, target, options) =>
  kernel.mount({ type, source: 'project', target, options });

for (const [host, options] of [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
])
  test(`noother closes a host folder to other users for stat, open and directory search, and the owner and group keep it${host}`, {
    ...TIMEOUT,
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const given = await folder(t);
    const { kernel, run, ids, stranger } = await booted(t, given, options, ['wasix-python']);
    await mountOf(kernel, 'hostfs', '/mnt/shut', { ...ids, noother: '' });
    await mountOf(kernel, 'hostfs', '/mnt/plain', ids);
    const kinds = {
      shell: (user, at) => run(user, 'bash', '-c', SHELL, 'bash', at),
      python: (user, at) => run(user, 'python3', '-c', PYTHON, at),
      ...(options.blocking === 'async' ? {} : { js: (user, at) => run(user, 'asker', at) }),
    };
    const open = '755 644 777 604 read listed';
    const kept = '750 640 770 600 read listed';
    const shut = '750 EACCES EACCES EACCES EACCES EACCES';
    for (const [kind, ask] of Object.entries(kinds))
      for (const [user, at, expected] of [
        ['root', '/mnt/shut', kept],
        ['worker', '/mnt/shut', kept],
        ['mate', '/mnt/shut', kept],
        ['stranger', '/mnt/shut', shut],
        ['worker', '/mnt/plain', open],
        ['stranger', '/mnt/plain', open],
      ])
        assert.deepEqual(
          [kind, user, at, (await ask(user, at)).stdout],
          [kind, user, at, expected]
        );

    for (const [user, at, said] of [
      ['worker', '/mnt/shut', 'ran\n'],
      ['mate', '/mnt/shut', 'ran\n'],
      ['stranger', '/mnt/shut', ''],
      ['stranger', '/mnt/plain', 'ran\n'],
    ])
      assert.deepEqual(
        [user, at, (await run(user, 'bash', '-c', `${at}/tool`)).stdout],
        [user, at, said]
      );

    const reopen = async (at) =>
      (await run('root', 'python3', '-c', REOPEN, at, String(stranger))).stdout;
    assert.equal(await reopen('/mnt/plain/note'), 'read');
    assert.equal(await reopen('/mnt/shut/note'), 'EACCES');
    for (const [name, mode] of Object.entries(HOST_MODES))
      assert.equal((await stat(join(given.dir, name))).mode & 0o777, mode, name);
  });

test(
  'what a program creates or changes under noother keeps its mode on the host, and shows no bits for others',
  TIMEOUT,
  async (t) => {
    const given = await folder(t);
    const { kernel, run, ids } = await booted(t, given, {}, ['wasix-python']);
    await mountOf(kernel, 'hostfs', '/mnt/shut', { ...ids, noother: '' });
    const script = [
      'cd /mnt/shut; echo new > made; chmod 666 note; chmod 777 sub/in',
      'stat -c "%a %n" made note sub/in open tool',
      'cat made; rm made',
    ].join('\n');
    const made = await run('worker', 'bash', '-c', script);
    assert.deepEqual(made, {
      status: 0,
      stdout: '640 made\n660 note\n770 sub/in\n660 open\n750 tool\nnew\n',
      stderr: '',
    });
    const python = [
      'import os',
      "fd = os.open('/mnt/shut/fresh', os.O_CREAT | os.O_RDWR, 0o666)",
      "print(*[format(m & 0o777, 'o') for m in (os.fstat(fd).st_mode, os.stat('/mnt/shut/fresh').st_mode)])",
      'os.fchmod(fd, 0o604)',
      "print(*[format(m & 0o777, 'o') for m in (os.fstat(fd).st_mode, os.stat('/mnt/shut/fresh').st_mode)])",
    ].join('\n');
    assert.deepEqual(await run('worker', 'python3', '-c', python), {
      status: 0,
      stdout: '640 640\n600 600\n',
      stderr: '',
    });
    const onHost = async (name) => ((await stat(join(given.dir, name))).mode & 0o777).toString(8);
    assert.deepEqual(
      [await onHost('note'), await onHost('sub/in'), await onHost('fresh')],
      ['666', '777', '604']
    );
  }
);

const FATLIKE = `export default function () {
  const at = { '/': ['directory', 0o40755], '/file': ['file', 0o100644], '/bare': ['file'], '/link': ['symlink', 0o120777] };
  return {
    capabilities: { symlinks: true },
    handlers: {
      async getattr(path) {
        if (!at[path]) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        const [kind, mode] = at[path];
        return { kind, size: 0, mtime: 0, ...(mode ? { mode } : {}) };
      },
      async readlink() { return 'file'; },
      async readdir() { return []; },
    },
  };
}`;

test(
  'noother takes the bits for others off the mode that umask, fmask and dmask give, and changes nothing else',
  TIMEOUT,
  async (t) => {
    const { kernel, run } = await booted(t, undefined);
    await kernel.writeFile(
      '/node_modules/fatlike/package.json',
      JSON.stringify({ slicc: { filesystems: { fatlike: { module: 'd.mjs' } } } })
    );
    await kernel.writeFile('/node_modules/fatlike/d.mjs', FATLIKE);
    const modes = async (type, options, names) => {
      await mountOf(kernel, type, '/mnt/shut', options);
      const paths = names.map((name) => `/mnt/shut${name}`);
      const { stdout, stderr } = await run('root', 'stat', '-c', '%a', ...paths);
      assert.equal(stderr, '');
      await kernel.umount('/mnt/shut');
      return stdout.trim().split('\n').join(' ');
    };
    for (const [options, plain, shut] of [
      [{}, '755 644 644', '750 640 640'],
      [{ umask: '000' }, '777 666 666', '770 660 660'],
      [{ umask: '022' }, '755 644 644', '750 640 640'],
      [{ umask: '077' }, '700 600 600', '700 600 600'],
      [{ umask: '070' }, '707 606 606', '700 600 600'],
      [{ fmask: '000' }, '755 666 666', '750 660 660'],
      [{ dmask: '000' }, '777 644 644', '770 640 640'],
      [{ fmask: '111', dmask: '002' }, '775 666 666', '770 660 660'],
      [{ umask: '077', dmask: '000' }, '777 600 600', '770 600 600'],
    ]) {
      const names = ['', '/file', '/bare'];
      assert.deepEqual([options, await modes('fatlike', options, names)], [options, plain]);
      for (const noother of ['', '0'])
        assert.deepEqual(
          [options, noother, await modes('fatlike', { ...options, noother }, names)],
          [options, noother, shut]
        );
    }
    assert.deepEqual(
      [await modes('tmpfs', {}, ['']), await modes('tmpfs', { noother: '' }, [''])],
      ['755', '750']
    );
  }
);

test(
  'a program and a line of /etc/fstab can ask for noother, and the mount table shows it',
  TIMEOUT,
  async (t) => {
    const given = await folder(t);
    const { kernel: seed } = await booted(t, given);
    await seed.writeFile('/etc/fstab', 'project /mnt/shut hostfs noother,ro 0 0\n');
    seed.terminate();
    const kernel = await createNodeKernel({
      root: seed.root,
      users: 'enforce',
      hostfs: given.hostfs,
    });
    t.after(() => kernel.terminate());
    const line = async () => (await kernel.mounts()).find(({ target }) => target === '/mnt/shut');
    for (let i = 0; (await line())?.state !== 'ok'; i++) {
      assert.ok(i < 750, 'the fstab line is mounted');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual((await line()).options, { noother: '', ro: '' });
    const run = async (user, script) =>
      (await kernel.run(['bash', '-c', script], { cwd: '/', user })).stdout;
    assert.equal(await run('root', 'stat -c %a /mnt/shut/open'), '660\n');
    assert.equal(await run('stranger', 'cat /mnt/shut/open'), '');
    assert.match(
      await run('root', 'grep /mnt/shut /proc/mounts || cat /proc/mounts'),
      /\/mnt\/shut hostfs [^\n]*noother/
    );
    const mounttest = new URL('fixtures/mounttest/', import.meta.url);
    for (const file of ['package.json', 'bin/mounttest.wasm'])
      await kernel.writeFile(
        `/node_modules/mounttest/${file}`,
        await readFile(new URL(file, mounttest))
      );
    const asked =
      "mounttest mount project /mnt/plain hostfs 0 'noother' && stat -c %a /mnt/plain/open";
    assert.equal(await run('root', asked), '660\n');
  }
);

for (const users of ['off', 'report'])
  test(
    `with users: '${users}' noother shows in the modes and refuses nobody`,
    TIMEOUT,
    async (t) => {
      const given = await folder(t);
      const kernel = await createNodeKernel({ users, hostfs: given.hostfs });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils');
      await kernel.writeFile('/mnt/shut/.keep', '');
      await kernel.mount({
        type: 'hostfs',
        source: 'project',
        target: '/mnt/shut',
        options: { noother: '' },
      });
      const { stdout } = await kernel.run(
        ['bash', '-c', 'stat -c %a /mnt/shut /mnt/shut/open; cat /mnt/shut/note'],
        { cwd: '/' }
      );
      assert.equal(stdout, '750\n660\nseed\n');
    }
  );
