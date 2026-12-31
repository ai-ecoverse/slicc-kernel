import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { Dac } from '../../src/fs/dac.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';
import { memoryHost } from './hostfs-memory-host.mjs';
import { HOSTS, install, program } from './packages.mjs';

const LIST = `export default async (ctx) => {
  const [, dir] = ctx.argv;
  const said = [];
  const code = (err) => err.code;
  const sorted = (names) => String(names.sort());
  said.push(await ctx.fs.readdir(dir).then(sorted, code));
  try {
    said.push(sorted(ctx.sync.fs.readdir(dir)));
  } catch (err) {
    said.push(err.code);
  }
  for (const op of ['stat', 'lstat', 'readFile', 'readlink'])
    said.push(await ctx.fs[op](dir + '/file').then(() => 'found', code));
  said.push(await ctx.fs.readdir(dir + '/folder').then(() => 'found', code));
  await ctx.write(1, said.join(' '));
}`;
const PYTHON = `import errno, os, sys
dir = sys.argv[1]
def said(what):
  try: print(what())
  except OSError as err: print(errno.errorcode[err.errno])
def kind(entry):
  if entry.is_symlink(): return entry.name + '@'
  return entry.name + ('/' if entry.is_dir(follow_symlinks=False) else '')
said(lambda: ' '.join(sorted(os.listdir(dir))))
said(lambda: ' '.join(sorted(kind(entry) for entry in os.scandir(dir))))
said(lambda: [entry.stat(follow_symlinks=False) for entry in os.scandir(dir)])
for look in (os.stat, os.lstat, open, os.readlink):
  said(lambda: look(dir + '/file'))
for look in (os.listdir, os.chdir):
  said(lambda: look(dir + '/folder'))`;
const SETUP = `for dir in /opt/list /dev/shm/list; do
  mkdir -p $dir/folder $dir.x; echo secret > $dir/file; ln -s file $dir/link; echo > $dir.x/file
  chmod 744 $dir; chmod 711 $dir.x
done`;
const LINKED = '/mnt/linked/list';
const lines = (names) => names.map((name) => `${name}\n`).join('');

for (const { name, options, js, skip } of HOSTS) {
  const boot = async (t, more) => {
    const host = memoryHost(serveHostfsPort, { numbered: true, folders: { takes: true } });
    t.after(() => host.close());
    for (const path of ['list', 'list/folder', 'list.x']) host.make(path);
    host.write('list/file', 'secret\n');
    host.write('list.x/file', '');
    host.chmod('list', 0o744);
    host.chmod('list.x', 0o711);
    const kernel = await createNodeKernel({
      ...options,
      ...more,
      hostfs: async () => host.grant(),
    });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
    if (js) await program(kernel, 'list', LIST);
    await kernel.users.add({ name: 'cone' });
    const made = await kernel.run(['bash', '-c', `mkdir -p /mnt/linked; ${SETUP}`], { cwd: '/' });
    assert.equal(made.status, 0, made.stderr);
    await kernel.mount({ type: 'hostfs', source: 'linked', target: '/mnt/linked' });
    return kernel;
  };
  const row = (title, run) => test(`${title} (${name}, #3187)`, { timeout: 120_000, skip }, run);

  row('a folder that is readable but not searchable shows names and types', async (t) => {
    const kernel = await boot(t, { users: 'enforce' });
    const client = await attachKernel(await kernel.connect({ user: 'cone' }), { locks: null });
    t.after(() => client.close());
    const as = { cwd: '/', user: 'cone' };
    const bash = (line) => kernel.run(['bash', '-c', line], as);
    for (const dir of ['/opt/list', '/dev/shm/list', LINKED]) {
      const names = dir === LINKED ? ['file', 'folder'] : ['file', 'folder', 'link'];
      const types = { file: 'file', folder: 'folder/', link: 'link@' };
      const kinds = names.map((entry) => types[entry]);
      assert.deepEqual(await bash(`ls ${dir}`), { status: 0, stdout: lines(names), stderr: '' });
      const marked = {
        status: 0,
        stdout: lines(['file', 'folder/', ...names.slice(2)]),
        stderr: '',
      };
      assert.deepEqual(await bash(`ls -p ${dir}`), marked);
      const globbed = await bash(`echo ${dir}/*`);
      assert.equal(globbed.stdout, `${names.map((entry) => `${dir}/${entry}`).join(' ')}\n`);
      const long = await bash(`ls -l ${dir}`);
      assert.equal(long.status, 1);
      assert.deepEqual(
        long.stdout
          .trim()
          .split('\n')
          .slice(1)
          .map((line) => line.replace(/ +/g, ' ')),
        names.map(
          (entry) => `${{ file: '-', folder: 'd', link: 'l' }[entry]}????????? ? ? ? ? ? ${entry}`
        )
      );
      for (const entry of names)
        assert.ok(long.stderr.includes(`cannot access '${dir}/${entry}': Permission denied`));
      for (const line of [`cat ${dir}/file`, `cd ${dir}`, `ls ${dir}/folder`, `stat ${dir}/file`]) {
        const refused = await bash(line);
        assert.notEqual(refused.status, 0, line);
        assert.match(refused.stderr, /Permission denied/, line);
      }
      const python = await kernel.run(['python3', '-c', PYTHON, dir], as);
      const said = [names.join(' '), kinds.join(' '), ...Array(7).fill('EACCES')];
      assert.equal(python.stdout, lines(said), python.stderr);
      if (js) {
        const { stdout } = await kernel.run(['list', dir], as);
        assert.equal(stdout, [names, names, ...Array(5).fill('EACCES')].join(' '));
      }
      assert.deepEqual((await client.fs.readdir(dir)).sort(), names);
      for (const op of ['stat', 'lstat', 'readFile', 'readlink'])
        await assert.rejects(client.fs[op](`${dir}/file`), { code: 'EACCES' }, op);
      const root = await kernel.run(['bash', '-c', `ls -l ${dir}/file; ls -p ${dir}`], {
        cwd: '/',
      });
      assert.match(root.stdout, / 7 .*file\nfile\nfolder\/\n(link\n)?$/);
    }
  });

  row('a folder that is searchable but not readable is not listed', async (t) => {
    const kernel = await boot(t, { users: 'enforce' });
    const client = await attachKernel(await kernel.connect({ user: 'cone' }), { locks: null });
    t.after(() => client.close());
    const as = { cwd: '/', user: 'cone' };
    for (const dir of ['/opt/list.x', '/dev/shm/list.x', `${LINKED}.x`]) {
      const ls = await kernel.run(['ls', dir], as);
      assert.deepEqual([ls.status, ls.stdout], [2, '']);
      assert.match(ls.stderr, /Permission denied/);
      const python = await kernel.run(['python3', '-c', PYTHON, dir], as);
      assert.deepEqual(python.stdout.split('\n').slice(0, 3), Array(3).fill('EACCES'));
      if (js) assert.match((await kernel.run(['list', dir], as)).stdout, /^EACCES EACCES found/);
      await assert.rejects(client.fs.readdir(dir), { code: 'EACCES' });
      assert.equal((await client.fs.stat(`${dir}/file`)).isFile, true);
    }
  });

  row('a connection with only some folders gets the same, less what is off its list', async (t) => {
    const kernel = await boot(t, { users: 'enforce' });
    const folders = ['/opt/list/file', '/opt/list/folder', '/usr', '/bin', '/node_modules'];
    const port = await kernel.connect({ user: 'cone', folders });
    const client = await attachKernel(port, { locks: null });
    t.after(() => client.close());
    const run = async (...argv) => {
      const out = [];
      const decoder = new TextDecoder();
      const onStdout = (data) => out.push(typeof data === 'string' ? data : decoder.decode(data));
      await client.run(argv, { cwd: '/', onStdout });
      return out.join('');
    };
    assert.deepEqual((await client.fs.readdir('/opt/list')).sort(), ['file', 'folder']);
    assert.equal(await run('ls', '-p', '/opt/list'), 'file\nfolder/\n');
    const said = await run('python3', '-c', PYTHON, '/opt/list');
    assert.equal(said, lines(['file folder', 'file folder/', ...Array(7).fill('EACCES')]));
    await assert.rejects(client.fs.stat('/opt/list/file'), { code: 'EACCES' });
  });

  row("users 'report' reports the look at an entry, not the listing", async (t) => {
    const denials = [];
    const onDenial = ({ op, path }) => denials.push([op, path]);
    const kernel = await boot(t, { users: 'report', onDenial });
    denials.length = 0;
    const as = { cwd: '/', user: 'cone' };
    assert.equal((await kernel.run(['bash', '-c', 'echo /opt/list/*'], as)).status, 0);
    assert.deepEqual(
      denials.filter(([op]) => op.startsWith('readdir')),
      []
    );
    assert.equal((await kernel.run(['cat', '/opt/list/file'], as)).stdout, 'secret\n');
    assert.ok(denials.some(([, path]) => path === '/opt/list/file'));
  });
}

test('the kernel sends name, type and inode of the entries and nothing else (#3187)', async (t) => {
  const fs = new OpfsFs(memoryRoot(), new MemoryMeta());
  fs.trackOwners();
  const owner = (mode) => ({ uid: 0, gid: 0, mode });
  await fs.mkdir('/list', { owner: owner(0o755) });
  await fs.mkdir('/list/folder', { owner: owner(0o700) });
  await fs.writeFile('/list/file', 'secret', owner(0o600));
  await fs.symlink('/secret/target', '/list/link', owner(0o777));
  const token = mintSyncFsToken({
    fs,
    cwd: '/',
    cred: () => userCred(1001, 1001),
    dac: new Dac('enforce'),
    pid: 2,
  });
  t.after(() => revokeSyncFsToken(token));
  const listed = () => dispatchSyncFs({ token, op: 'readdir-stat', path: '/list' });
  const full = (await listed()).json;
  assert.equal(full.find(([name]) => name === 'file')[1].size, 6);
  await fs.chmod('/list', 0o744);
  const ino = Object.fromEntries(full.map(([name, st]) => [name, st.ino]));
  const none = {
    typeOnly: true,
    isDirectory: false,
    isFile: false,
    isSymbolicLink: false,
    size: 0,
  };
  assert.deepEqual((await listed()).json, [
    ['file', { ...none, isFile: true, mode: 0o100000, ino: ino.file }],
    ['folder', { ...none, isDirectory: true, mode: 0o040000, ino: ino.folder }],
    ['link', { ...none, isSymbolicLink: true, mode: 0o120000, ino: ino.link }],
  ]);
  await fs.chmod('/list', 0o711);
  assert.equal((await listed()).errno, 'EACCES');
});
