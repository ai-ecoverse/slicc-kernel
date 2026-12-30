import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { memoryHost } from './hostfs-memory-host.mjs';

const BASH = new URL('../../node_modules/@ai-ecoverse/wasm-bash/', import.meta.url);
const MOUNTTEST = new URL('fixtures/mounttest/', import.meta.url);
const TAGS = ['synthetic-tag', 'second-tag'];
const TIMEOUT = { timeout: 60_000 };
const PAGE = { origin: 'page' };
const UNKNOWN = { origin: 'unknown' };
const REFUSED = { refused: true };
const spec = (target, options) => ({
  type: 'hostfs',
  source: 'project',
  target,
  ...(options ? { options } : {}),
});

async function install(kernel, base, at) {
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`${at}/${relative(fileURLToPath(base), file)}`, await readFile(file));
  }
}

async function until(check) {
  for (let i = 0; !(await check()); i++) {
    assert.ok(i < 750, `still not: ${check}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function page(t) {
  const host = memoryHost(serveHostfsPort);
  t.after(() => host.close());
  const asked = [];
  const given = {
    host,
    asked,
    answer: () => host.grant(),
    hostfs: async (source, options) => {
      asked.push({ source, ...options });
      return given.answer(options);
    },
    take: () => asked.splice(0),
  };
  return given;
}

async function boot(t, given, options = {}) {
  const kernel = await createNodeKernel({
    hostfs: given.hostfs,
    hostfsOrigins: true,
    ...options,
  });
  t.after(() => kernel.terminate());
  return kernel;
}

async function programs(kernel) {
  await install(kernel, BASH, '/node_modules/@ai-ecoverse/wasm-bash');
  await install(kernel, MOUNTTEST, '/node_modules/mounttest');
}

async function clientOf(t, kernel, options) {
  const client = await attachKernel(await kernel.connect(options));
  t.after(() => client.close());
  return client;
}

const code = (work) =>
  Promise.resolve()
    .then(work)
    .then(
      () => 'mounted',
      (err) => err.code
    );

const folders = async (kernel) =>
  (await kernel.mounts()).filter((entry) => entry.type === 'hostfs');

const listed = async (kernel, target) =>
  (await folders(kernel)).find((entry) => entry.target === target);

const again = ({ type, source, target, options }) => ({ type, source, target, options });

const MOUNTS = 'while read -r line; do echo "$line"; done < /proc/mounts';

test(
  'the hook is told who mounts a folder, and only the page can read it back',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const root = memoryRoot();
    const first = await boot(t, given, { root });
    await programs(first);
    await first.writeFile('/etc/fstab', 'project /mnt/line hostfs ro 0 0\n');
    for (const name of ['line', 'page']) await first.writeFile(`/mnt/${name}/.keep`, '');
    await first.users.add({ name: 'worker', groups: ['dialout'] });
    first.terminate();

    const kernel = await boot(t, given, { root });
    const { uid, gid, groups } = (await kernel.users.list()).find(({ name }) => name === 'worker');
    await until(async () => (await listed(kernel, '/mnt/line'))?.state === 'ok');
    assert.deepEqual(given.take(), [
      { source: 'project', readonly: true, origin: { kind: 'fstab' } },
    ]);

    const byPage = await kernel.mount(spec('/mnt/page'), PAGE);
    assert.deepEqual(given.take(), [
      { source: 'project', readonly: false, origin: { kind: 'page' } },
    ]);

    const claimed = { token: byPage.token, origin: { kind: 'page' }, how: PAGE };
    const bound = await clientOf(t, kernel, { user: 'worker', tag: TAGS[0] });
    await bound.fs.mkdir('/tmp/bound');
    const seen = await bound.mount({ ...spec('/tmp/bound'), ...claimed });
    const [asBound] = given.take();
    assert.deepEqual(asBound.origin, { kind: 'client', uid, gid, user: 'worker', tags: [TAGS[0]] });

    const free = await clientOf(t, kernel, { tag: TAGS[0] });
    await free.fs.mkdir('/tmp/free');
    await free.mount(spec('/tmp/free'));
    assert.deepEqual(given.take()[0].origin, { kind: 'unbound-client', tags: [TAGS[0]] });

    const run = async (script, options) => {
      const r = await bound.run(['bash', '-c', script], { cwd: '/tmp', ...options });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    await bound.fs.mkdir('/tmp/program');
    const pid = Number(
      await run(
        "echo $$; exec mounttest mount project /tmp/program hostfs 0 'token=x,origin=page'",
        {
          tag: TAGS[1],
        }
      )
    );
    const [{ origin }] = given.take();
    const { ppid, ...process } = origin;
    assert.deepEqual(process, {
      kind: 'process',
      pid,
      uid,
      gid,
      user: 'worker',
      groups,
      users: 'enforce',
      tags: TAGS,
    });

    const shown = await folders(kernel);
    assert.deepEqual(
      shown.map(({ target, origin, token }) => [target, origin.kind, typeof token]),
      [
        ['/mnt/line', 'fstab', 'undefined'],
        ['/mnt/page', 'page', 'string'],
        ['/tmp/bound', 'client', 'string'],
        ['/tmp/free', 'unbound-client', 'string'],
        ['/tmp/program', 'process', 'string'],
      ]
    );
    assert.equal(new Set(shown.map(({ token }) => token)).size, 5);
    for (const entry of [seen, ...(await bound.mounts()), ...(await free.mounts())])
      assert.deepEqual([entry.token, entry.origin], [undefined, undefined]);
    const table = await run(MOUNTS);
    assert.match(table, /\/tmp\/program hostfs/);
    for (const { token } of shown.slice(1)) assert.ok(!table.includes(token));
  }
);

test(
  'a folder mounts, lists, unloads and comes back with its origin from the listed values, whoever mounted it',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const root = memoryRoot();
    const first = await boot(t, given, { root });
    await programs(first);
    for (const name of ['real', 'plain']) await first.writeFile(`/mnt/${name}/.keep`, '');
    await first.users.add({ name: 'worker' });
    const { uid, gid } = (await first.users.list()).find(({ name }) => name === 'worker');
    const worker = await clientOf(t, first, { user: 'worker', tag: TAGS[0] });
    await worker.fs.symlink('/mnt/real', '/home/worker/link');
    await worker.fs.mkdir('/home/worker/own');
    await first.mount(spec('/home/worker/link', { ro: '', umask: '077' }), PAGE);
    await first.mount(spec('/mnt/plain'), PAGE);
    const mounted = await worker.run(
      ['mounttest', 'mount', 'project', '/home/worker/own', 'hostfs', '0', 'uid=0,gid=0'],
      { cwd: '/tmp' }
    );
    assert.equal(mounted.status, 0, mounted.stderr);
    const before = await folders(first);
    assert.deepEqual(before.map(again), [
      spec('/mnt/real', { ro: '', umask: '077' }),
      spec('/mnt/plain', {}),
      spec('/home/worker/own', { uid: String(uid), gid: String(gid) }),
    ]);
    given.take();
    first.terminate();

    const second = await boot(t, given, { root });
    const alias = { ...again(before[0]), target: '/home/worker/link' };
    assert.equal(await code(() => second.mount(alias, { token: before[0].token })), 'ESTALE');
    for (const entry of before) {
      const { token } = entry;
      const options = Object.fromEntries(Object.entries(entry.options).reverse());
      const restored = await second.mount({ ...again(entry), options }, { token });
      assert.deepEqual([restored.token, restored.origin], [token, entry.origin]);
      assert.deepEqual(given.take(), [
        {
          source: 'project',
          readonly: 'ro' in entry.options,
          origin: entry.origin,
          reconnect: true,
        },
      ]);
    }
    const after = await folders(second);
    assert.deepEqual(after.map(again), before.map(again));
    assert.deepEqual(
      after.map(({ origin }) => origin.kind),
      ['page', 'page', 'process']
    );
  }
);

test(
  'a token for another mount, another root or none is refused, asks nobody and keeps the record',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const root = memoryRoot();
    const first = await boot(t, given, { root });
    for (const name of ['a', 'b']) await first.writeFile(`/mnt/${name}/.keep`, '');
    const options = { uid: '1000', gid: '1000' };
    const { token } = await first.mount(spec('/mnt/a', options), PAGE);
    const bare = await first.mount(spec('/mnt/b'), PAGE);
    given.take();
    first.terminate();

    const kernel = await boot(t, given, { root });
    const wrong = [
      spec('/mnt/a', { ...options, uid: '1001' }),
      spec('/mnt/a', { ...options, gid: '1001' }),
      spec('/mnt/a', { uid: '1000' }),
      spec('/mnt/a', { gid: '1000' }),
      spec('/mnt/a'),
      spec('/mnt/a', { ...options, ro: '' }),
      spec('/mnt/a', { ...options, umask: '000' }),
      spec('/mnt/a', { ...options, fmask: '000' }),
      spec('/mnt/a', { ...options, dmask: '000' }),
      spec('/mnt/b', options),
      { ...spec('/mnt/a', options), source: 'other' },
    ];
    for (const each of wrong)
      assert.equal(await code(() => kernel.mount(each, { token })), 'ESTALE', JSON.stringify(each));
    for (const added of [{ uid: '0' }, { gid: '0' }, { umask: '022' }])
      assert.equal(
        await code(() => kernel.mount(spec('/mnt/b', added), { token: bare.token })),
        'ESTALE'
      );
    assert.equal(
      await code(() => kernel.mount(spec('/mnt/a', options), { token: 'made-up' })),
      'ESTALE'
    );

    for (const how of [
      undefined,
      {},
      { origin: 'fstab' },
      { origin: { kind: 'process', uid: 0 } },
      { token: 7 },
      { token, origin: 'page' },
    ])
      assert.equal(await code(() => kernel.mount(spec('/mnt/a', options), how)), 'EINVAL');
    const elsewhere = await boot(t, given);
    await elsewhere.writeFile('/mnt/a/.keep', '');
    assert.equal(await code(() => elsewhere.mount(spec('/mnt/a', options), { token })), 'ESTALE');
    assert.deepEqual([given.asked, await folders(kernel)], [[], []]);

    assert.equal(await code(() => kernel.mount(spec('/mnt/a', options), { token })), 'mounted');
    assert.equal(
      await code(() => kernel.mount({ ...spec('/mnt/b'), type: 'tmpfs' }, PAGE)),
      'EINVAL'
    );
    assert.equal(await code(() => kernel.mount({ ...spec('/mnt/b'), type: 'tmpfs' })), 'mounted');
  }
);

test(
  'an unknown folder mounts nothing: a yes needs a mount from the page, a no stays until one, and no answer keeps neither',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const root = memoryRoot();
    let kernel = await boot(t, given, { root });
    await kernel.writeFile('/mnt/old/.keep', '');
    const restart = async () => {
      kernel.terminate();
      kernel = await boot(t, given, { root });
    };
    const ask = () => code(() => kernel.mount(spec('/mnt/old'), UNKNOWN));
    const question = [
      { source: 'project', readonly: false, origin: { kind: 'unknown' }, reconnect: true },
    ];
    const nothing = async () => assert.deepEqual(await folders(kernel), []);

    for (const answer of [
      () => undefined,
      () => given.host.grant(),
      () => Promise.reject(new Error('the tab is closing')),
    ]) {
      given.answer = answer;
      assert.equal(await ask(), 'EACCES');
      assert.deepEqual(given.take(), question);
      await nothing();
    }

    given.answer = () => REFUSED;
    assert.equal(await ask(), 'EACCES');
    assert.deepEqual(given.take(), question);
    given.answer = () => given.host.grant();
    for (const pause of [async () => {}, restart]) {
      await pause();
      assert.equal(await ask(), 'EACCES');
      assert.deepEqual(given.take(), []);
      await nothing();
    }

    const { token, origin } = await kernel.mount(spec('/mnt/old'), PAGE);
    assert.deepEqual([given.take().length, origin], [1, { kind: 'page' }]);
    await restart();
    assert.equal(await code(() => kernel.mount(spec('/mnt/old'), { token })), 'mounted');
    await kernel.umount('/mnt/old');
    given.take();
    assert.equal(await ask(), 'EACCES');
    assert.deepEqual(given.take(), question);
  }
);

test(
  'a refusal leaves nothing mounted, is asked once and ends the token, at once and on a later reconnect',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const root = memoryRoot();
    const first = await boot(t, given, { root });
    await programs(first);
    await first.writeFile('/mnt/a/.keep', '');
    given.answer = () => REFUSED;
    assert.equal(await code(() => first.mount(spec('/mnt/a'), PAGE)), 'EACCES');
    const refused = await first.run(
      ['mounttest', 'mount', 'project', '/mnt/a', 'hostfs', '0', ''],
      {
        cwd: '/',
      }
    );
    assert.match(refused.stderr, /Permission denied/);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual([given.take().length, await folders(first)], [2, []]);

    given.answer = () => given.host.grant();
    const { token } = await first.mount(spec('/mnt/a'), PAGE);
    given.take();
    first.terminate();
    const second = await boot(t, given, { root });
    await second.mount(spec('/mnt/a'), { token });
    given.answer = () => REFUSED;
    await given.host.connection(1).opened;
    given.host.connection(1).drop();
    await until(async () => (await folders(second)).length === 0);
    assert.deepEqual(
      given.take().map(({ origin, reconnect }) => [origin.kind, reconnect]),
      [
        ['page', true],
        ['page', true],
      ]
    );
    given.answer = () => given.host.grant();
    assert.equal(await code(() => second.mount(spec('/mnt/a'), { token })), 'ESTALE');
    assert.equal(await code(() => second.mount(spec('/mnt/a'), UNKNOWN)), 'EACCES');
    assert.deepEqual(given.take(), []);
  }
);

test(
  'a refused line of /etc/fstab is tried once at each boot and stores no refusal, and a stored one does not stop it',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const root = memoryRoot();
    const seed = await boot(t, given, { root });
    await seed.writeFile('/etc/fstab', 'project /mnt/line hostfs rw 0 0\n');
    await seed.writeFile('/mnt/line/.keep', '');
    seed.terminate();
    const line = [{ source: 'project', readonly: false, origin: { kind: 'fstab' } }];
    const started = async (state) => {
      const kernel = await boot(t, given, { root });
      await until(async () => (await listed(kernel, '/mnt/line'))?.state === state);
      assert.deepEqual(given.take(), line);
      return kernel;
    };

    given.answer = () => REFUSED;
    for (let i = 0; i < 2; i++) {
      const kernel = await started('failed');
      assert.match((await listed(kernel, '/mnt/line')).error, /refused/);
      kernel.terminate();
    }
    const asking = await started('failed');
    assert.equal(await code(() => asking.mount(spec('/mnt/line'), UNKNOWN)), 'EACCES');
    assert.deepEqual(
      given.take().map(({ origin }) => origin.kind),
      ['unknown']
    );
    asking.terminate();

    given.answer = () => given.host.grant();
    const kernel = await started('ok');
    await kernel.umount('/mnt/line');
    assert.equal(await code(() => kernel.mount(spec('/mnt/line'), UNKNOWN)), 'EACCES');
    assert.deepEqual(given.take(), []);
  }
);

test(
  "a refused program or client leaves no refusal for the folder, so the next one and the page's question are still asked",
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const kernel = await boot(t, given);
    await programs(kernel);
    await kernel.writeFile('/mnt/a/.keep', '');
    const client = await clientOf(t, kernel, {});
    const program = () =>
      kernel.run(['mounttest', 'mount', 'project', '/mnt/a', 'hostfs', '0', ''], { cwd: '/' });
    given.answer = () => REFUSED;
    assert.match((await program()).stderr, /Permission denied/);
    assert.equal(await code(() => client.mount(spec('/mnt/a'))), 'EACCES');
    given.answer = () => undefined;
    assert.equal(await code(() => kernel.mount(spec('/mnt/a'), UNKNOWN)), 'EACCES');
    given.answer = () => given.host.grant();
    assert.equal((await program()).status, 0);
    assert.deepEqual(
      given.take().map(({ origin }) => origin.kind),
      ['process', 'unbound-client', 'unknown', 'process']
    );
  }
);

const OFFLINE = () =>
  Promise.reject(
    Object.assign(new Error('no host folder project'), { code: 'EACCES', ...REFUSED })
  );

test(
  'a hook that fails refuses nothing: the folder waits without its files, the token lasts and nothing is stored',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const root = memoryRoot();
    let kernel = await boot(t, given, { root });
    await programs(kernel);
    for (const name of ['a', 'b']) await kernel.writeFile(`/mnt/${name}/.keep`, '');
    const restart = async () => {
      kernel.terminate();
      given.take();
      kernel = await boot(t, given, { root });
    };
    const r = await kernel.run(['mounttest', 'mount', 'project', '/mnt/a', 'hostfs', '0', ''], {
      cwd: '/',
    });
    assert.equal(r.status, 0, r.stderr);
    const [{ token, origin }] = await folders(kernel);
    assert.equal(origin.kind, 'process');

    given.answer = OFFLINE;
    for (let i = 0; i < 2; i++) {
      await restart();
      const waiting = await kernel.mount(spec('/mnt/a'), { token });
      assert.deepEqual([waiting.state, waiting.token, waiting.origin], ['nomedium', token, origin]);
    }
    given.answer = () => given.host.grant();
    await until(async () => (await listed(kernel, '/mnt/a')).state === 'ok');
    assert.ok(given.take().every((asked) => asked.origin.kind === 'process'));

    given.answer = OFFLINE;
    const made = await kernel.mount(spec('/mnt/b'), PAGE);
    assert.equal(made.state, 'nomedium');
    await restart();
    for (let i = 0; i < 2; i++) {
      assert.equal(await code(() => kernel.mount(spec('/mnt/a'), UNKNOWN)), 'EACCES');
      assert.equal(given.take().length, 1);
    }
    given.answer = () => given.host.grant();
    for (const [target, last] of [
      ['/mnt/a', token],
      ['/mnt/b', made.token],
    ])
      assert.equal((await kernel.mount(spec(target), { token: last })).state, 'ok');
  }
);

test(
  "the page's own mount ends the folder's older tokens, but not those of other folders or of a folder that is still mounted",
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const root = memoryRoot();
    const first = await boot(t, given, { root });
    for (const name of ['a', 'b']) await first.writeFile(`/mnt/${name}/.keep`, '');
    const client = await clientOf(t, first, {});
    for (const name of ['a', 'b']) await client.mount(spec(`/mnt/${name}`));
    const [a, b] = await folders(first);
    given.take();
    assert.equal(await code(() => first.mount(spec('/mnt/a'), PAGE)), 'EBUSY');
    first.terminate();

    const second = await boot(t, given, { root });
    assert.equal(
      (await second.mount(spec('/mnt/a'), { token: a.token })).origin.kind,
      'unbound-client'
    );
    second.terminate();
    const third = await boot(t, given, { root });
    const made = await third.mount(spec('/mnt/a'), PAGE);
    third.terminate();
    given.take();

    const last = await boot(t, given, { root });
    assert.equal(await code(() => last.mount(spec('/mnt/a'), { token: a.token })), 'ESTALE');
    assert.deepEqual(given.take(), []);
    for (const { target, token, origin } of [made, b]) {
      const back = await last.mount(spec(target), { token });
      assert.deepEqual([back.token, back.origin], [token, origin]);
    }
  }
);

const OVERLAPPED = {
  'the page': (kernel) => kernel.mount(spec('/mnt/a'), PAGE),
  'a saved token': (kernel, { token }) => kernel.mount(spec('/mnt/a'), { token }),
  'a client': (_, { client }) => client.mount(spec('/mnt/a')),
  'a program': (kernel) =>
    kernel.run(['mounttest', 'mount', 'project', '/mnt/a', 'hostfs', '0', ''], { cwd: '/' }),
};

for (const [who, mount] of Object.entries(OVERLAPPED))
  test(
    `while ${who} mounts a folder, a mount of it by the page is EBUSY, asks nobody and leaves the first one's token good`,
    TIMEOUT,
    async (t) => {
      const given = page(t);
      const root = memoryRoot();
      const seed = await boot(t, given, { root });
      await programs(seed);
      await seed.writeFile('/mnt/a/.keep', '');
      const { token } = await seed.mount(spec('/mnt/a'), PAGE);
      seed.terminate();
      given.take();

      const kernel = await boot(t, given, { root });
      const client = await clientOf(t, kernel, {});
      const answered = Promise.withResolvers();
      given.answer = () => answered.promise;
      const first = mount(kernel, { token, client });
      await until(() => given.asked.length === 1);
      for (let i = 0; i < 2; i++)
        assert.equal(await code(() => kernel.mount(spec('/mnt/a'), PAGE)), 'EBUSY');
      assert.equal(given.take().length, 1);
      answered.resolve(given.host.grant());
      const { status = 0, stderr } = await first;
      assert.equal(status, 0, stderr);
      const [made] = await folders(kernel);
      kernel.terminate();

      given.answer = () => given.host.grant();
      const last = await boot(t, given, { root });
      const back = await last.mount(spec('/mnt/a'), { token: made.token });
      assert.deepEqual([back.state, back.token, back.origin], ['ok', made.token, made.origin]);
    }
  );

test(
  'of several mounts of a folder at once one is made and its token lasts, whoever asks, and a question to the page holds none up',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const root = memoryRoot();
    let kernel = await boot(t, given, { root });
    await kernel.writeFile('/mnt/a/.keep', '');
    const byPage = () => code(() => kernel.mount(spec('/mnt/a'), PAGE));
    for (const order of [
      [byPage, byPage],
      ['client', byPage],
      [byPage, 'client', byPage],
    ]) {
      const client = await clientOf(t, kernel, {});
      const byClient = () => code(() => client.mount(spec('/mnt/a')));
      const said = await Promise.all(order.map((by) => (by === 'client' ? byClient() : by())));
      assert.deepEqual(said.sort(), [...order.slice(1).map(() => 'EBUSY'), 'mounted']);
      const [{ token }] = await folders(kernel);
      kernel.terminate();
      kernel = await boot(t, given, { root });
      assert.equal((await kernel.mount(spec('/mnt/a'), { token })).state, 'ok');
      await kernel.umount('/mnt/a');
    }

    given.take();
    const answered = Promise.withResolvers();
    given.answer = () => answered.promise;
    const unknown = code(() => kernel.mount(spec('/mnt/a'), UNKNOWN));
    await until(() => given.asked.length === 1);
    given.answer = () => given.host.grant();
    assert.equal(await byPage(), 'mounted');
    answered.resolve(undefined);
    assert.equal(await unknown, 'EACCES');
  }
);

for (const [name, answer] of [
  ['', (given) => given.host.grant()],
  [' while the host is offline', OFFLINE],
])
  test(
    `after a stored no the page's own mount${name} mounts and clears it, so the next unknown is asked again`,
    TIMEOUT,
    async (t) => {
      const given = page(t);
      const root = memoryRoot();
      const first = await boot(t, given, { root });
      await first.writeFile('/mnt/a/.keep', '');
      const unknown = (kernel) => code(() => kernel.mount(spec('/mnt/a'), UNKNOWN));
      given.answer = () => REFUSED;
      assert.equal(await unknown(first), 'EACCES');
      assert.equal(given.take().length, 1);
      assert.equal(await unknown(first), 'EACCES');
      assert.deepEqual(given.take(), []);

      given.answer = () => answer(given);
      const made = await first.mount(spec('/mnt/a'), PAGE);
      assert.deepEqual([made.target, made.origin], ['/mnt/a', { kind: 'page' }]);
      first.terminate();
      given.take();
      const second = await boot(t, given, { root });
      assert.equal(await unknown(second), 'EACCES');
      assert.deepEqual(
        given.take().map(({ origin }) => origin.kind),
        ['unknown']
      );
    }
  );

test(
  'an unmount by the page, a client or a program ends the token, and closing the kernel keeps it',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const kernel = await boot(t, given);
    await programs(kernel);
    await kernel.writeFile('/mnt/a/.keep', '');
    const client = await clientOf(t, kernel, {});
    for (const unmount of [
      () => kernel.umount('/mnt/a'),
      () => client.umount('/mnt/a'),
      () => kernel.run(['mounttest', 'umount', '/mnt/a', '0'], { cwd: '/' }),
    ]) {
      const { token } = await kernel.mount(spec('/mnt/a'), PAGE);
      await until(() => code(unmount).then((said) => said === 'mounted'));
      assert.deepEqual(await folders(kernel), []);
      assert.equal(await code(() => kernel.mount(spec('/mnt/a'), { token })), 'ESTALE');
    }
  }
);

test(
  'without hostfsOrigins a mount, the hook and the list are as they were',
  TIMEOUT,
  async (t) => {
    const given = page(t);
    const kernel = await boot(t, given, { hostfsOrigins: false });
    await kernel.writeFile('/mnt/a/.keep', '');
    const entry = await kernel.mount(spec('/mnt/a'));
    const fields = ['checksByName', 'followsLinks', 'options', 'source', 'state', 'target', 'type'];
    assert.deepEqual(Object.keys(entry).sort(), fields);
    assert.deepEqual(await folders(kernel), [entry]);
    assert.deepEqual(given.take(), [{ source: 'project', readonly: false }]);
    await kernel.umount('/mnt/a');
    for (const how of [PAGE, UNKNOWN, { token: 'made-up' }])
      assert.equal(await code(() => kernel.mount(spec('/mnt/a'), how)), 'EINVAL');
    assert.deepEqual(given.asked, []);
  }
);

const stores = () => import('../../src/mount/hostfs-records.ts');

function launched(t, hostfsRecords, hostfs) {
  const l = new Launcher({
    fs: new OpfsFs(memoryRoot()),
    users: 'enforce',
    createWorker: () => assert.fail('no program may start'),
    hostfs,
    hostfsRecords,
  });
  t.after(() => l.unmountAll());
  return l;
}

test('a kernel that cannot keep records mounts no host folder and asks nobody', async (t) => {
  const l = launched(t, (await stores()).noRecords(), async () =>
    assert.fail('the hook was asked')
  );
  await l.prepare();
  await l.fs.mkdir('/a');
  for (const how of [PAGE, UNKNOWN, { token: 'made-up' }])
    assert.equal(await code(() => l.mount(spec('/a'), how)), 'EIO');
  assert.deepEqual(l.pageMounts(), []);
});

test('a refusal that cannot be kept still mounts nothing', async (t) => {
  const records = (await stores()).memoryRecords();
  records.refuse = async () => {
    throw new Error('the disk is full');
  };
  const l = launched(t, records, async () => REFUSED);
  await l.prepare();
  await l.fs.mkdir('/a');
  for (const how of [PAGE, UNKNOWN])
    assert.equal(await code(() => l.mount(spec('/a'), how)), 'EIO');
  assert.deepEqual(l.pageMounts(), []);
});

test('a process that is gone before or while its origin is kept gets ESRCH, and the hook is not asked', async (t) => {
  const given = page(t);
  const records = (await stores()).memoryRecords();
  const kept = [];
  const { keep, drop } = records;
  let during = () => {};
  records.keep = async (record) => {
    kept.push(record.token);
    during();
    await keep(record);
  };
  records.drop = async (token) => {
    kept.splice(kept.indexOf(token), 1);
    await drop(token);
  };
  const l = launched(t, records, given.hostfs);
  await l.prepare();
  await l.fs.mkdir('/a');
  const pid = 81;
  const known = { cred: () => userCred(0, 0), dumpable: () => true };
  l.jobs.add(pid, undefined, () => undefined);
  const { signal } = new AbortController();
  const mount = () =>
    code(() => l.processMount(pid, { ...spec('/a'), flags: 0, data: '' }, signal));
  assert.equal(await mount(), 'ESRCH');
  l.creds.set(pid, known);
  const nameOf = l.sealed.userOf;
  during = () => l.creds.delete(pid);
  assert.equal(await mount(), 'ESRCH');
  assert.deepEqual([given.asked, kept, l.pageMounts()], [[], [], []]);
  during = () => {};
  l.sealed.userOf = nameOf;
  l.creds.set(pid, known);
  assert.equal(await mount(), 'mounted');
  assert.deepEqual(
    given.take().map(({ origin }) => [origin.kind, origin.pid, origin.uid]),
    [['process', pid, 0]]
  );
});
