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
  const [, at, dir] = ctx.argv;
  if (at === 'chmod') {
    await ctx.fs.chmod(dir, 0o600);
    return void (await ctx.write(1, ((await ctx.fs.stat(dir)).mode & 0o7777).toString(8)));
  }
  if (at === 'create') {
    await ctx.fs.mkdir(dir + '/js-dir', { recursive: false, mode: 0o700 });
    await (await ctx.open(dir + '/js-file', { write: true, create: true, mode: 0o600 })).close();
    return;
  }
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

async function fixture(kernel, name, files) {
  for (const file of files)
    await kernel.writeFile(
      `/node_modules/${name}/${file}`,
      await readFile(new URL(`fixtures/${name}/${file}`, import.meta.url))
    );
}

const installMounttest = (kernel) =>
  fixture(kernel, 'mounttest', ['package.json', 'bin/mounttest.wasm']);
const installCopytest = (kernel) =>
  fixture(kernel, 'copytest', ['package.json', 'bin/copytest.wasm']);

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
  };
}

const mountOf = (kernel, type, target, options) =>
  kernel.mount({ type, source: 'project', target, options });

const HOSTS = [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
];

const skipped = ({ blocking }) =>
  blocking === 'async' && typeof WebAssembly.Suspending !== 'function';

for (const [host, options] of HOSTS)
  test(`noother closes a host folder to other users for stat, open and directory search, and the owner and group keep it${host}`, {
    ...TIMEOUT,
    skip: skipped(options),
  }, async (t) => {
    const given = await folder(t);
    const { kernel, run, ids } = await booted(t, given, options, ['wasix-python']);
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

    for (const [name, mode] of Object.entries(HOST_MODES))
      assert.equal((await stat(join(given.dir, name))).mode & 0o777, mode, name);
  });

const octal = (mode) => (mode & 0o7777).toString(8);

async function hostModes(dir, names) {
  const modes = {};
  for (const name of names) modes[name] = octal((await stat(join(dir, name))).mode);
  return modes;
}

const PYTHON_CHMOD = `
import os
os.chmod('/mnt/shut/note', 0o640)
fd = os.open('/mnt/shut/open', os.O_RDONLY)
os.fchmod(fd, 0o607)
made = os.open('/mnt/shut/py-new', os.O_CREAT | os.O_WRONLY, 0o644)
os.write(made, b'x')
os.fchmod(made, 0o600)
os.mkdir('/mnt/shut/py-dir')
os.listdir('/mnt/shut/py-dir')
os.chmod('/mnt/shut/py-dir', 0o700)
print(*[format(m & 0o7777, 'o') for m in (os.stat('/mnt/shut/note').st_mode, os.fstat(fd).st_mode)], end='')
`;

for (const [host, options] of HOSTS)
  test(`under noother a chmod sets the bits for owner, group and the special ones on the host, and never those for others${host}`, {
    ...TIMEOUT,
    skip: skipped(options),
  }, async (t) => {
    const given = await folder(t);
    const { kernel, run, ids } = await booted(t, given, options, ['wasix-python']);
    await mountOf(kernel, 'hostfs', '/mnt/shut', { ...ids, noother: '' });
    const script = [
      'cd /mnt/shut; chmod 666 note; chmod o=,g+x open; chmod 1700 sub; chmod 600 sub/in; chmod g+w tool',
      'echo > sh-new; chmod 600 sh-new; mkdir sh-dir; chmod 700 sh-dir',
      'stat -c "%a %n" note open sub sub/in tool',
    ].join('\n');
    assert.deepEqual(await run('worker', 'bash', '-c', script), {
      status: 0,
      stdout: '660 note\n670 open\n1700 sub\n600 sub/in\n770 tool\n',
      stderr: '',
    });
    const names = ['note', 'open', 'sub', 'sub/in', 'tool', 'sh-new', 'sh-dir'];
    assert.deepEqual(await hostModes(given.dir, names), {
      note: '664',
      open: '676',
      sub: '1707',
      'sub/in': '604',
      tool: '775',
      'sh-new': '604',
      'sh-dir': '705',
    });
    const python = await run('worker', 'python3', '-c', PYTHON_CHMOD);
    assert.deepEqual(python, { status: 0, stdout: '640 600', stderr: '' });
    assert.deepEqual(await hostModes(given.dir, ['note', 'open', 'py-new', 'py-dir']), {
      note: '644',
      open: '606',
      'py-new': '604',
      'py-dir': '705',
    });
    await kernel.chmod('/mnt/shut/tool', 0o700);
    assert.deepEqual(await hostModes(given.dir, ['tool']), { tool: '705' });
    if (options.blocking === 'async') return;
    const js = await run('worker', 'asker', 'chmod', '/mnt/shut/note');
    assert.deepEqual(js, { status: 0, stdout: '600', stderr: '' });
    assert.deepEqual(await hostModes(given.dir, ['note']), { note: '604' });
  });

const PYTHON_CREATE = `
import os, sys, threading
os.umask(int(sys.argv[2], 8))
os.chdir(sys.argv[1])
made = lambda name, flags, *mode: os.close(os.open(name, os.O_CREAT | flags, *mode))
made('py-file', os.O_WRONLY)
made('py-secret', os.O_WRONLY, 0o600)
made('py-read', os.O_RDONLY, 0o640)
os.mkdir('py-dir')
os.mkdir('py-closed', 0o700)
with open('py-module', 'wb') as f: f.write(b'\\0asm\\1\\0\\0\\0')
thread = threading.Thread(target=made, args=('py-thread', os.O_WRONLY, 0o600))
thread.start()
thread.join()
`;

for (const users of ['enforce', 'off'])
  for (const [host, options] of HOSTS)
    test(`a file or folder created under noother gets the mode on the host that it gets without, with users: '${users}'${host}`, {
      ...TIMEOUT,
      skip: skipped(options),
    }, async (t) => {
      const given = await folder(t);
      const packages = ['wasix-python'];
      const { kernel, ids } = await booted(t, given, { ...options, users }, packages);
      await installCopytest(kernel);
      const owner = users === 'off' ? {} : ids;
      await mountOf(kernel, 'hostfs', '/mnt/shut', { ...owner, noother: '' });
      await mountOf(kernel, 'hostfs', '/mnt/plain', owner);
      const run = async (...argv) => {
        const user = users === 'off' ? {} : { user: 'worker' };
        const r = await kernel.run(argv, { cwd: '/', ...user });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout;
      };
      for (const [name, mode] of [
        ['private', 0o600],
        ['shared', 0o666],
      ]) {
        await writeFile(join(given.dir, name), 'seed\n');
        await chmod(join(given.dir, name), mode);
      }
      const seen = {};
      for (const at of ['shut', 'plain'])
        for (const umask of ['022', '077', '002', '000']) {
          const into = `in-${at}-${umask}`;
          await mkdir(join(given.dir, into));
          await chmod(join(given.dir, into), 0o777);
          const dir = `/mnt/${at}/${into}`;
          const copies = ['note', 'private', 'shared', 'tool']
            .map((name) => `copytest copy ../${name} copy-${name} 0 3`)
            .join('; ');
          await run(
            'bash',
            '-c',
            `umask ${umask}; cd ${dir}; echo > sh-file; mkdir sh-dir; mkdir -m 700 sh-closed; cp -p ../note cp-note; ${copies}`
          );
          await run('python3', '-c', PYTHON_CREATE, dir, umask);
          if (options.blocking !== 'async') await run('asker', 'create', dir);
          if (umask === '022' && users === 'off')
            for (const mode of [0o600, 0o644])
              await kernel.writeFile(`${dir}/page-${mode}`, 'x', { mode });
          const names = (await readdir(join(given.dir, into))).sort();
          seen[at] = { ...seen[at], [umask]: await hostModes(join(given.dir, into), names) };
        }
      for (const [umask, modes] of Object.entries(seen.shut)) {
        const plain = seen.plain[umask];
        assert.equal(modes['sh-closed'], users === 'off' ? '700' : '705');
        assert.equal(plain['sh-closed'], '700');
        assert.ok(['640', '644'].includes(modes['cp-note']), modes['cp-note']);
        for (const name of ['sh-closed', 'cp-note']) {
          delete modes[name];
          delete plain[name];
        }
      }
      assert.deepEqual(seen.shut, seen.plain);
      const modes = ['stat', '-c', '%a', 'py-file', 'py-dir'];
      const shown = await run('bash', '-c', `cd /mnt/shut/in-shut-022; ${modes.join(' ')}`);
      assert.equal(shown, '750\n750\n');
      for (const name of ['py-secret', 'py-thread'])
        assert.equal(seen.shut['000'][name], '600', name);
      assert.equal(seen.shut['077']['py-file'], '700');
      assert.equal(seen.shut['077']['py-dir'], '700');
      assert.equal(seen.shut['002']['py-file'], '775');
      if (users === 'enforce') assert.equal(seen.shut['022']['py-module'], '755');
    });

const PYTHON_COPY = `
import shutil
shutil.copy2('/mnt/shut/note', '/mnt/shut/py-copy')
`;

test(
  'a copy that keeps modes leaves the bits for others of its source and of a file it writes over, and opens a new file no further than it was made',
  TIMEOUT,
  async (t) => {
    const given = await folder(t);
    const { kernel, run, ids } = await booted(t, given, {}, ['wasix-python']);
    await installCopytest(kernel);
    await mountOf(kernel, 'hostfs', '/mnt/shut', { ...ids, noother: '' });
    const script = [
      'cd /mnt/shut; cp -p note cp-note; cp -p tool cp-tool; cp -p note open',
      'cp -r --preserve=mode sub cp-sub; copytest copy note kept 0 3 > /dev/null',
      'stat -c "%a %n" cp-note cp-tool open cp-sub cp-sub/in kept',
    ].join('\n');
    assert.deepEqual(await run('worker', 'bash', '-c', script), {
      status: 0,
      stdout: '640 cp-note\n750 cp-tool\n640 open\n770 cp-sub\n600 cp-sub/in\n640 kept\n',
      stderr: '',
    });
    assert.equal((await run('worker', 'python3', '-c', PYTHON_COPY)).stderr, '');
    const names = ['note', 'tool', 'sub', 'sub/in', 'cp-note', 'cp-tool', 'open'];
    assert.deepEqual(
      await hostModes(given.dir, [...names, 'cp-sub', 'cp-sub/in', 'kept', 'py-copy']),
      {
        note: '644',
        tool: '755',
        sub: '777',
        'sub/in': '604',
        'cp-note': '640',
        'cp-tool': '750',
        open: '646',
        'cp-sub': '775',
        'cp-sub/in': '600',
        kept: '644',
        'py-copy': '644',
      }
    );
  }
);

test(
  "noother takes no value but 1, and kernel.supports('mount-noother') says it is there",
  TIMEOUT,
  async (t) => {
    const given = await folder(t);
    const { kernel, run } = await booted(t, given);
    await installMounttest(kernel);
    assert.equal(kernel.supports('mount-noother'), true);
    for (const noother of ['0', 'true', 'false', 'yes', '01', ' '])
      await assert.rejects(mountOf(kernel, 'hostfs', '/mnt/shut', { noother }), { code: 'EINVAL' });
    for (const type of ['tmpfs', 'hostfs']) {
      await mountOf(kernel, type, '/mnt/shut', { noother: '1' });
      assert.equal((await run('root', 'stat', '-c', '%a', '/mnt/shut')).stdout, '750\n');
      await kernel.umount('/mnt/shut');
    }
    const asked = (data) =>
      run('root', 'mounttest', 'mount', 'project', '/mnt/shut', 'hostfs', '0', data);
    assert.match((await asked('noother=0')).stderr, /Invalid argument/);
    assert.equal((await kernel.mounts()).length, 0);
    assert.equal((await asked('noother=1')).status, 0);
    kernel.terminate();
    assert.equal(kernel.supports('mount-noother'), false);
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
      async readlink(path) {
        if (path === '/link') return 'file';
        throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
      },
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
      for (const noother of ['', '1'])
        assert.deepEqual(
          [options, noother, await modes('fatlike', { ...options, noother }, names)],
          [options, noother, shut]
        );
    }
    assert.equal(await modes('fatlike', { noother: '' }, ['/link']), '770');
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
    await installMounttest(kernel);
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
