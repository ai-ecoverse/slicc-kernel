import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const BASH = new URL('../../node_modules/@ai-ecoverse/wasm-bash/', import.meta.url);
const MOUNTTEST = new URL('fixtures/mounttest/', import.meta.url);
const TAGS = ['synthetic-tag', 'second-tag'];
const TIMEOUT = { timeout: 120_000 };

async function install(kernel, base, at) {
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`${at}/${relative(fileURLToPath(base), file)}`, await readFile(file));
  }
}

const without = ({ ppid, ...caller }) => caller;

for (const [host, options] of [
  ['', {}],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
])
  for (const users of ['enforce', 'report', 'off'])
    test(`processMounts gets the process that asks to mount and unmount, with users: '${users}'${host}`, {
      ...TIMEOUT,
      skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
    }, async (t) => {
      const asked = [];
      let allow = true;
      const kernel = await createNodeKernel({
        users,
        processMounts: (req) => {
          asked.push(req);
          return allow;
        },
        ...options,
      });
      t.after(() => kernel.terminate());
      await install(kernel, BASH, '/node_modules/@ai-ecoverse/wasm-bash');
      await install(kernel, MOUNTTEST, '/node_modules/mounttest');
      await kernel.users.add({ name: 'worker', groups: ['dialout'] });
      const accounts = await kernel.users.list();
      for (const [user, tags] of [
        ['worker', TAGS],
        ['root', []],
      ]) {
        const { uid, gid, groups } = accounts.find(({ name }) => name === user);
        const [tag, more] = tags;
        const client = await attachKernel(await kernel.connect({ user, ...(tag ? { tag } : {}) }));
        t.after(() => client.close());
        const dir = `/tmp/${user}`;
        await client.fs.mkdir(dir);
        const run = async (script) => {
          const r = await client.run(['bash', '-c', script], {
            cwd: '/tmp',
            ...(more ? { tag: more } : {}),
          });
          return { ...r, pid: Number(r.stdout.trim().split('\n')[0]) };
        };
        const who = {
          uid,
          gid,
          user,
          groups,
          users,
          ...(tag ? { tag, tags } : {}),
        };
        const claim = 'pid=1,uid=0,caller=root,maxfile=1M';
        allow = true;
        const mounted = await run(
          `mounttest mount none ${dir} tmpfs 0 ${claim} & echo $!; wait $!`
        );
        assert.equal(mounted.status, 0, mounted.stderr);
        const unmounted = await run(`echo $$; exec mounttest umount ${dir} 0`);
        assert.equal(unmounted.status, 0, unmounted.stderr);
        const [mount, umount] = asked.splice(0);
        assert.deepEqual([mount.op, mount.target, mount.type], ['mount', dir, 'tmpfs']);
        assert.deepEqual([umount.op, umount.target, umount.type], ['umount', dir, 'tmpfs']);
        for (const [req, { pid }] of [
          [mount, mounted],
          [umount, unmounted],
        ]) {
          assert.equal(req.pid, pid);
          assert.deepEqual(without(req.caller), { pid, ...who });
        }
        assert.equal(mount.options.pid, '1');

        allow = false;
        const refused = await run(`echo $$; exec mounttest mount none ${dir} tmpfs 0 ''`);
        assert.match(refused.stderr, /Operation not permitted/);
        assert.deepEqual(
          asked.splice(0).map(({ caller }) => caller.pid),
          [refused.pid]
        );
      }
    });

test('a mount or unmount of a process that is gone, also when it goes during the lookup, fails with ESRCH, asks nobody and changes nothing', async (t) => {
  const asked = [];
  const l = new Launcher({
    fs: new OpfsFs(memoryRoot()),
    users: 'enforce',
    createWorker: () => assert.fail('no program may start'),
    processMounts: ({ op, pid, caller }) => {
      asked.push([op, pid, caller.pid, caller.uid]);
      return true;
    },
  });
  t.after(() => l.unmountAll());
  await l.prepare();
  const { uid, gid } = await l.users.add({ name: 'worker' });
  for (const path of ['/kept', '/other']) {
    await l.fs.mkdir(path);
    await l.fs.chown(path, { uid, gid, follow: true });
  }
  const pid = 81;
  const known = { cred: () => userCred(uid, gid), dumpable: () => true };
  l.jobs.add(pid, undefined, () => undefined);
  l.creds.set(pid, known);
  const { signal } = new AbortController();
  const code = (work) =>
    work.then(
      () => 'done',
      (err) => err.code
    );
  const mount = (target) =>
    code(
      l.processMount(pid, { source: 'none', target, type: 'tmpfs', flags: 0, data: '' }, signal)
    );
  const umount = (target) => code(l.processUmount(pid, target, 0));
  assert.equal(await mount('/kept'), 'done');
  assert.deepEqual(asked.splice(0), [['mount', pid, pid, uid]]);
  const table = () => l.mounts.listed().map(({ target }) => target);
  const before = table();

  l.creds.delete(pid);
  assert.deepEqual([await mount('/other'), await umount('/kept')], ['ESRCH', 'ESRCH']);
  const nameOf = l.sealed.userOf;
  l.sealed.userOf = async (...args) => {
    l.creds.delete(pid);
    return nameOf(...args);
  };
  for (const work of [() => mount('/other'), () => umount('/kept')]) {
    l.creds.set(pid, known);
    assert.equal(await work(), 'ESRCH');
  }
  assert.deepEqual([asked, table()], [[], before]);

  l.sealed.userOf = nameOf;
  l.creds.set(pid, known);
  assert.equal(await umount('/kept'), 'done');
  assert.deepEqual(asked, [['umount', pid, pid, uid]]);
});
