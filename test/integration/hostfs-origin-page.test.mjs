import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

async function prepare(options = {}) {
  const { serveHostfsPort } = await import('/dist/index.js');
  window.origins?.terminate();
  window.asked = [];
  window.answer = 'grant';
  const attr = { kind: 'directory', size: 0, mtime: 0, mode: 0o40755 };
  const answers = {
    stat: attr,
    list: { entries: [] },
    statfs: { bsize: 4096, blocks: 1, bfree: 1 },
  };
  const transport = {
    capabilities: {},
    token: 'mock',
    maxIo: 1024,
    call: async (op) => {
      if (answers[op]) return answers[op];
      throw Object.assign(new Error(op), { code: 'EINVAL' });
    },
    read: async () => new Uint8Array(),
    write: async () => {},
    watch: (signal, _, opened) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true });
        opened();
      }),
  };
  const hostfs = async (source, asked) => {
    window.asked.push({ source, ...asked });
    if (window.answer === 'offline') throw new Error('no host folder');
    if (window.answer !== 'grant') return { refused: true };
    const { port1, port2 } = new MessageChannel();
    serveHostfsPort(port2, transport);
    return { port: port1, token: 'mock', capabilities: {} };
  };
  await window.secondKernel(
    { hostfs, hostfsOrigins: true, users: 'enforce', ...options },
    'origins'
  );
  window.tryMount = (...args) =>
    window.origins.mount(...args).then(
      () => 'mounted',
      (err) => err.code
    );
}

const spec = (target, options = {}) => ({ type: 'hostfs', source: 'project', target, options });

test('on the page a mount comes back after a reload with the origin the kernel stored, and a no stays stored', async (t) => {
  const { page, bash } = await booted(chrome, t);
  await bash('mkdir -p /mnt/page /mnt/client /mnt/old', { cwd: '/' });
  await page.evaluate(prepare);
  const first = await page.evaluate(
    async (specs) => {
      const { attachKernel } = await import('/dist/index.js');
      await window.origins.mount(specs.page, { origin: 'page' });
      const client = await attachKernel(await window.origins.connect({ tag: 'synthetic-tag' }));
      await client.mount(specs.client);
      window.answer = 'no';
      const unknown = await window.tryMount(specs.old, { origin: 'unknown' });
      const listed = await window.origins.mounts();
      const seen = await client.mounts();
      client.close();
      return { listed, seen, unknown, asked: window.asked };
    },
    {
      page: spec('/mnt/page', { umask: '077', ro: '' }),
      client: spec('/mnt/client'),
      old: spec('/mnt/old'),
    }
  );
  assert.deepEqual(
    first.asked.map(({ origin, readonly }) => [origin.kind, readonly]),
    [
      ['page', true],
      ['unbound-client', false],
      ['unknown', false],
    ]
  );
  assert.equal(first.unknown, 'EACCES');
  assert.deepEqual(
    first.listed.map(({ target, origin }) => [target, origin]),
    [
      ['/mnt/page', { kind: 'page' }],
      ['/mnt/client', { kind: 'unbound-client', tags: ['synthetic-tag'] }],
    ]
  );
  for (const entry of first.seen) assert.ok(!('token' in entry) && !('origin' in entry));

  await page.goto('/');
  await page.until(() => typeof window.secondKernel === 'function');
  await page.evaluate(prepare);
  const second = await page.evaluate(async (listed) => {
    const [{ token, type, source, target, options }] = listed;
    const changed = { type, source, target, options: { ...options, uid: '0' } };
    const refused = await window.tryMount(changed, { token });
    const unknown = await window.tryMount(
      { type, source, target: '/mnt/old', options: {} },
      { origin: 'unknown' }
    );
    const before = window.asked.length;
    for (const { token, type, source, target, options } of listed)
      await window.origins.mount({ type, source, target, options }, { token });
    const back = await window.origins.mounts();
    await window.origins.umount(target);
    const ended = await window.tryMount({ type, source, target, options }, { token });
    return { refused, unknown, before, back, ended, asked: window.asked };
  }, first.listed);
  assert.deepEqual(
    [second.refused, second.unknown, second.before, second.ended],
    ['ESTALE', 'EACCES', 0, 'ESTALE']
  );
  assert.deepEqual(second.back, first.listed);
  assert.deepEqual(
    second.asked.map(({ origin, reconnect }) => [origin.kind, reconnect]),
    [
      ['page', true],
      ['unbound-client', true],
    ]
  );
});

test('on the page a new mount by the page ends the old token in IndexedDB, and a hook that fails keeps the new one', async (t) => {
  const { page, bash } = await booted(chrome, t);
  await bash('mkdir -p /mnt/page', { cwd: '/' });
  const at = spec('/mnt/page');
  const mount = (how, answer = 'grant') =>
    page.evaluate(
      async (at, how, answer) => {
        window.answer = answer;
        const said = await window.tryMount(at, how);
        const [entry] = await window.origins.mounts();
        return { said, state: entry?.state, token: entry?.token };
      },
      at,
      how,
      answer
    );
  await page.evaluate(prepare);
  const old = await mount({ origin: 'page' });
  await page.evaluate(prepare);
  const made = await mount({ origin: 'page' }, 'offline');
  assert.deepEqual([old.state, made.state], ['ok', 'nomedium']);
  await page.evaluate(prepare);
  assert.equal((await mount({ token: old.token })).said, 'ESTALE');
  assert.deepEqual(await mount({ token: made.token }), {
    said: 'mounted',
    state: 'ok',
    token: made.token,
  });
});

test('on the page two mounts of a folder at once make one, and its token in IndexedDB outlives a new kernel', async (t) => {
  const { page, bash } = await booted(chrome, t);
  await bash('mkdir -p /mnt/page', { cwd: '/' });
  const at = spec('/mnt/page');
  await page.evaluate(prepare);
  const { said, token } = await page.evaluate(async (at) => {
    const twice = [1, 2].map(() => window.tryMount(at, { origin: 'page' }));
    const said = await Promise.all(twice);
    const [entry] = await window.origins.mounts();
    return { said, token: entry.token };
  }, at);
  assert.deepEqual(said.sort(), ['EBUSY', 'mounted']);
  await page.evaluate(prepare);
  const again = await page.evaluate((at, how) => window.tryMount(at, how), at, { token });
  assert.equal(again, 'mounted');
});

test('a page kernel without a metadata database refuses host folders that need a record', async (t) => {
  const { page, bash } = await booted(chrome, t);
  await bash('mkdir -p /mnt/page', { cwd: '/' });
  await page.evaluate(prepare, { metadata: false });
  const got = await page.evaluate(
    async (at) => [
      await window.tryMount(at, { origin: 'page' }),
      await window.tryMount(at, { origin: 'unknown' }),
      await window.tryMount(at),
      window.asked.length,
      (await window.origins.mounts()).length,
    ],
    spec('/mnt/page')
  );
  assert.deepEqual(got, ['EIO', 'EIO', 'EINVAL', 0, 0]);
});
