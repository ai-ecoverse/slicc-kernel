import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { program } from './packages.mjs';

const TABLE = '/var/spool/cron/crontabs/root';
const CHANGES = [
  ...[
    '/etc/crontab',
    TABLE,
    '/srv/tab',
    '/srv/spool/root',
    '/srv/plain',
    '/srv/new',
    '/var/log/x',
  ].map((path) => ['writeFile', path, 'text']),
  ...['/etc/crontab', TABLE, '/srv/spool/root', '/etc', '/var/spool'].map((path) => ['rm', path]),
  ...['/srv/tab', '/srv/plain', '/etc/other', '/var/log'].map((path) => ['rm', path]),
  ...['/var/spool/cron/link', '/srv/spool/link', '/srv/link', '/etc/link'].map((path) => [
    'symlink',
    '/srv/plain',
    path,
  ]),
  ...['/etc/crontab', TABLE, '/srv/spool/root', '/srv/moved', '/etc/moved'].map((path) => [
    'rename',
    '/srv/plain',
    path,
  ]),
  ['rename', '/etc', '/moved'],
  ['rename', '/etc/crontab', '/etc/crontab'],
  ['rename', '/srv/tab', '/srv/tab2'],
];
const FENCED = /^(\/etc|\/etc\/crontab|\/var\/spool.*|\/srv\/spool\/.*)$/;
const refused = ([method, ...args]) => {
  if (method === 'writeFile') return FENCED.test(args[0]) || args[0] === '/srv/tab';
  if (method === 'rename') return args[0] !== args[1] && args.some((path) => FENCED.test(path));
  return FENCED.test(method === 'symlink' ? args[1] : args[0]);
};

const CHANGE = `export default async (ctx) => {
  const [method, ...args] = JSON.parse(ctx.argv.at(-1));
  await ctx.write(1, await ctx.fs[method](...args).then(() => 'done', (e) => e.code));
}`;

const code = (work) =>
  work.then(
    () => 'done',
    (err) => err.code
  );

async function reset(page) {
  const made = ['crontab', 'moved', 'link', 'other'].map((name) => `/etc/${name}`);
  for (const path of [...made, '/var', '/srv', '/moved']) await page.fs.rm(path, { force: true });
  for (const path of ['/var/spool/cron/crontabs', '/var/log', '/srv']) await page.fs.mkdir(path);
  for (const path of ['/etc/crontab', '/etc/other', TABLE, '/srv/plain', '/var/log/x'])
    await page.fs.writeFile(path, 'before');
  await page.fs.symlink('/etc/crontab', '/srv/tab');
  await page.fs.symlink('/var/spool/cron/crontabs', '/srv/spool');
}

for (const users of ['enforce', 'report', 'off'])
  test(`a tagged client's changes give the same answer as a program's with the same tag, with users: '${users}'`, async (t) => {
    const kernel = await createNodeKernel({ users, onDenial: () => {} });
    t.after(() => kernel.terminate());
    await program(kernel, 'change', CHANGE);
    const connect = async (options) => attachKernel(await kernel.connect(options));
    const [untagged, tagged] = [await connect({}), await connect({ tag: 'agent' })];
    for (const change of CHANGES) {
      const label = change.join(' ');
      const [method, ...args] = change;
      if (users === 'off' && args[0] === '/etc') continue;
      const want = users !== 'off' && refused(change) ? 'EACCES' : 'done';
      await reset(untagged);
      const ran = await tagged.run(['change', JSON.stringify(change)], { cwd: '/' });
      assert.equal(ran.stdout, want, `program: ${label} ${ran.stderr}`);
      await reset(untagged);
      assert.equal(await code(tagged.fs[method](...args)), want, `client: ${label}`);
      if (want === 'done') continue;
      assert.equal(await tagged.fs.readText('/etc/crontab'), 'before', label);
      assert.equal(await tagged.fs.readText(TABLE), 'before', label);
      assert.equal(await tagged.fs.readText('/srv/spool/root'), 'before', label);
      if (args[0] !== '/etc')
        assert.equal(await code(untagged.fs[method](...args)), 'done', `untagged: ${label}`);
    }
  });

test('a change by a tagged client asks the storage for no more than one by an untagged client', async (t) => {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const kernel = await createNodeKernel({ users: 'enforce', root, meta });
  t.after(() => kernel.terminate());
  let asked = [];
  for (const name of ['get', 'fresh', 'update']) {
    const own = meta[name].bind(meta);
    meta[name] = (...args) => {
      asked.push(`${name} ${JSON.stringify(args[0])}`);
      return own(...args);
    };
  }
  const handles = Object.getPrototypeOf(root);
  for (const name of ['getFileHandle', 'getDirectoryHandle', 'removeEntry']) {
    const own = handles[name];
    t.mock.method(handles, name, function (...args) {
      asked.push(`${name} ${args[0]}`);
      return own.apply(this, args);
    });
  }
  const [untagged, tagged] = [
    await attachKernel(await kernel.connect()),
    await attachKernel(await kernel.connect({ tag: 'agent' })),
  ];
  const steps = [
    (fs) => fs.writeFile('/srv/work/deep/file', 'one'),
    (fs) => fs.writeFile('/srv/work/deep/file', 'two'),
    (fs) => fs.rename('/srv/work/deep/file', '/srv/work/deep/next'),
    (fs) => fs.symlink('next', '/srv/work/deep/link'),
    (fs) => fs.writeFile('/srv/work/deep/link', 'three'),
    (fs) => fs.rm('/srv/work/deep/link'),
    (fs) => fs.rm('/srv/work/deep/next'),
  ];
  const cost = async ({ fs }) => {
    const costs = [];
    for (const step of steps) {
      asked = [];
      await step(fs);
      costs.push(asked);
    }
    return costs;
  };
  await untagged.fs.mkdir('/srv/work/deep');
  await cost(untagged);
  const plain = await cost(untagged);
  assert.ok(plain.every((calls) => calls.length > 0));
  assert.deepEqual(await cost(tagged), plain);
});
