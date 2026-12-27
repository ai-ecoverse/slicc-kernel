import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { hostfsProxy } from './hostfs-proxy.mjs';
import { HOSTS, install, program } from './packages.mjs';

const RENAME = `export default async (ctx) => {
  const [from, to] = ctx.argv.slice(-2);
  await ctx.write(1, await ctx.fs.rename(from, to).then(() => 'moved', (e) => e.code) + '\\n');
}`;
const PYTHON = `import errno, os, sys, threading
def move():
    try:
        os.rename(sys.argv[1], sys.argv[2])
        print('moved')
    except OSError as e:
        print(errno.errorcode[e.errno])
move()
t = threading.Thread(target=move)
t.start()
t.join()`;

const FILES = { a: 'one', 'sub/b': 'two' };
const TREES = ['/mnt/folder', '/mnt', '/srv/deep/memory', '/srv/deep', '/srv/deep/', '/dev/shm'];

async function computer(t) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-mv-mount-'));
  const proxy = await hostfsProxy({ folders: { project: dir } });
  t.after(async () => {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(dir, 'sub'));
  for (const [name, text] of Object.entries(FILES)) await writeFile(join(dir, name), text);
  const files = async () => {
    const found = {};
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      const at = join(entry.parentPath, entry.name);
      if (entry.isFile()) found[at.slice(dir.length + 1)] = await readFile(at, 'utf8');
    }
    return found;
  };
  return { files, grant: () => proxy.grant('project') };
}

async function boot(t, folder, options) {
  const kernel = await createNodeKernel({ ...options, hostfs: folder.grant });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
  await kernel.users.add({ name: 'cone' });
  for (const path of ['/mnt/folder/.keep', '/mnt/other', '/srv/deep/memory/.keep', '/two/f'])
    await kernel.writeFile(path, path);
  const { uid, gid } = (await kernel.users.list()).find(({ name }) => name === 'cone');
  const ids = { uid: String(uid), gid: String(gid) };
  await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/folder', options: ids });
  await kernel.mount({ type: 'tmpfs', source: 'none', target: '/srv/deep/memory' });
  for (const path of ['/srv/deep/memory/kept', '/srv/deep/plain', '/dev/shm/kept'])
    await kernel.writeFile(path, path);
  const sh = async (script, user = 'root') => {
    const r = await kernel.run(['bash', '-c', script], { cwd: '/', user });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { kernel, sh };
}

const LIST = 'ls -AR /mnt /srv /dev/shm /two /home/cone; ls /';

for (const { name, options, js, skip } of HOSTS)
  test(`mv of a mount point, or of a folder that holds one, fails and leaves the files where they are (${name})`, {
    timeout: 120_000,
    skip,
  }, async (t) => {
    const folder = await computer(t);
    const { kernel, sh } = await boot(t, folder, { users: 'enforce', ...options });
    if (js) await program(kernel, 'jsrename', RENAME);
    const before = (await sh(LIST)).stdout;
    const whole = async (label) => {
      assert.deepEqual(await folder.files(), FILES, label);
      assert.equal((await sh(LIST)).stdout, before, label);
    };
    for (const from of TREES)
      for (const to of ['/moved', '/two/moved', '/dev/shm/moved']) {
        if (to.startsWith(from)) continue;
        const label = `${from} ${to}`;
        const moved = await sh(`mv ${from} ${to}`);
        await whole(label);
        assert.equal(moved.status, 1, label);
        assert.match(moved.stderr, /^mv: cannot move .*: Resource busy\n$/, label);
        const python = await kernel.run(['python3', '-c', PYTHON, from, to], { cwd: '/' });
        assert.equal(python.stdout, 'EBUSY\nEBUSY\n', label);
        if (js) assert.equal((await sh(`jsrename ${from} ${to}`)).stdout, 'EBUSY\n', label);
      }
    const own = await sh('mv /mnt/folder ~/moved', 'cone');
    assert.match(own.stderr, /^mv: cannot move .*: (Resource busy|Permission denied)\n$/);
    const linked = await sh('ln -s /mnt /two/link && mv /two/link/folder /moved; rm /two/link');
    assert.match(linked.stderr, /^mv: cannot move .*: Resource busy\n$/);
    await whole('through a link, and by its owner');

    assert.deepEqual(await sh('mv /mnt/folder/sub /two/sub && cat /two/sub/b', 'root'), {
      status: 0,
      stdout: 'two',
      stderr: '',
    });
    assert.deepEqual(await folder.files(), { a: 'one' });
  });

test('mv leaves a mount point alone with modes that are not enforced too (glue)', async (t) => {
  for (const users of ['report', 'off']) {
    const folder = await computer(t);
    const { sh } = await boot(t, folder, { users });
    for (const from of ['/mnt/folder', '/mnt'])
      assert.match((await sh(`mv ${from} /moved`)).stderr, /cannot move .*: Resource busy/, users);
    assert.deepEqual(await folder.files(), FILES, users);
  }
});
