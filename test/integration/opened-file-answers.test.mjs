import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { attachKernel, createNodeKernel, memoryRoot, serveHostfsPort } from '../../dist/node.js';
import { openMeta } from '../../src/fs/meta.ts';
import { inProcessMount } from '../../src/mount/in-process.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { linkHost } from './hostfs-link-host.mjs';
import { namedRoot, namedStore } from './named-root.mjs';
import { crossed, twoTabs } from './opened-file.mjs';

const NAMES = ['connect-folders-checked', 'connect-folders-renames'];

const withoutMove = (dir) =>
  new Proxy(dir, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key === 'getFileHandle')
        return async (...args) =>
          new Proxy(await target.getFileHandle(...args), {
            get: (file, name) => {
              if (name === 'move') return undefined;
              const own = Reflect.get(file, name);
              return typeof own === 'function' ? own.bind(file) : own;
            },
          });
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

test('a kernel says that it checks the opened file only where an open file keeps its name', async (t) => {
  const roots = [
    ['the root in memory', () => memoryRoot(), true],
    ['a root that refuses to replace an open file', () => namedRoot(namedStore()), true],
    ['a root that replaces an open file', () => namedRoot(namedStore({ locks: false })), false],
    ['a root that cannot rename', () => withoutMove(namedRoot(namedStore())), false],
  ];
  for (const [what, root, keeps] of roots)
    for (const users of ['enforce', 'report', 'off']) {
      const at = root();
      const kernel = await createNodeKernel({ root: at, users, onDenial: () => {} });
      t.after(() => kernel.terminate());
      for (const name of NAMES)
        assert.equal(
          kernel.supports(name),
          keeps && users === 'enforce',
          `${what}, users ${users}`
        );
      const left = [];
      for await (const name of at.keys()) if (name.startsWith('.slicc-room')) left.push(name);
      assert.deepEqual(left, [], what);
      kernel.terminate();
      for (const name of NAMES) assert.equal(kernel.supports(name), false);
    }
});

test('a mount on which owner and mode are checked by name says so, and tmpfs does not', async (t) => {
  const host = linkHost(t, serveHostfsPort, { nofollow: true });
  const kernel = await createNodeKernel({ users: 'enforce', hostfs: host.connect });
  t.after(() => kernel.terminate());
  for (const at of ['/mnt/host', '/mnt/tmp', '/mnt/driver'])
    await kernel.writeFile(`${at}/.keep`, '');
  await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/host' });
  await kernel.mount({ type: 'tmpfs', source: 'none', target: '/mnt/tmp' });
  await kernel.mount(
    inProcessMount({ type: 'own', source: 'none', target: '/mnt/driver' }, { handlers: tmpfs() })
  );
  const mounts = (await kernel.mounts()).map(({ target, checksByName }) => [target, checksByName]);
  assert.deepEqual(mounts.sort(), [
    ['/mnt/driver', true],
    ['/mnt/host', true],
    ['/mnt/tmp', undefined],
  ]);
});

test('a small read asks the metadata once more than before when two tabs are open, and never for root', async (t) => {
  const factory = new IDBFactory();
  const stores = [await openMeta('one', factory), await openMeta('one', factory)];
  const tabs = await twoTabs(t, { stores });
  const cone = (await tabs.connect(true)).fs;
  const root = (await attachKernel(await tabs.kernel.connect({}))).fs;
  const path = '/srv/work/small';
  await cone.writeFile(path, 'hello');
  const cost = async (act) => {
    await act();
    await act();
    const before = stores[0].transactions();
    await act();
    const after = stores[0].transactions();
    return [after.reads - before.reads, after.writes - before.writes];
  };
  assert.deepEqual(await cost(() => root.readFile(path)), [0, 0]);
  assert.deepEqual(await cost(() => cone.stat(path)), [0, 0]);
  assert.deepEqual(await cost(() => cone.readFile(path)), [1, 0]);
  assert.deepEqual(await cost(() => cone.writeFile(path, 'hello')), [1, 0]);
  tabs.other.terminate();
});

test('a file that another tab replaces by a rename again and again is always there to read', async (t) => {
  const tabs = await twoTabs(t);
  const client = (await tabs.connect(true)).fs;
  const path = '/srv/work/f';
  for (const mode of [0o644, 0o600]) {
    await tabs.mover.writeFile(path, 'old');
    await tabs.mover.chmod?.(path, mode);
    let over = false;
    const renames = (async () => {
      let n = 0;
      for (; !over; n++) {
        await tabs.mover.writeFile(`${path}.new`, 'old');
        await tabs.mover.rename(`${path}.new`, path);
      }
      return n;
    })();
    const said = new Set();
    for (let i = 0; i < 400; i++)
      said.add(
        await client.readFile(path).then(
          (bytes) => new TextDecoder().decode(bytes),
          (err) => err.code
        )
      );
    over = true;
    assert.ok((await renames) > 3);
    assert.deepEqual([...said], ['old'], mode.toString(8));
  }
});

test('a program writes on through its descriptor when it has renamed the file and another tab makes one at the old name', async (t) => {
  const tabs = await twoTabs(t);
  const client = await tabs.connect(true);
  const script = 'cd $1; exec 3>>f; mv f g; echo more >&3 && exec 3>&-; cat g';
  let made = 0;
  for (const numbered of [true, false])
    for (let at = 1; at <= 12; at++) {
      const dir = `/srv/work/${numbered}-${at}-`;
      await client.fs.mkdir(dir);
      await client.fs.writeFile(`${dir}/f`, 'sent\n');
      if (numbered) await client.run(['chmod', '600', `${dir}/f`], { cwd: '/' });
      else await tabs.store.update(`${dir}/f`, () => undefined);
      const run = () => client.run(['bash', '-c', script, 'bash', dir], { cwd: '/' });
      const { answer } = await crossed(tabs, dir, { from: 'move ', at }, run, async () => {
        if (await tabs.admin.exists(`${dir}/f`)) return;
        await tabs.admin.writeFile(`${dir}/f`, 'new');
        made++;
      });
      const { status, stdout, stderr } = answer;
      assert.deepEqual(
        [status, stdout, stderr],
        [0, 'sent\nmore\n', ''],
        `step ${at}, ${numbered}`
      );
    }
  assert.ok(made > 10, `${made} files made`);
});
