import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { faultyRoot } from './cut-guests.mjs';
import { HOSTS, install, program } from './packages.mjs';
import { MOUNT, picked } from './slow-saves.mjs';

const FILE = '/proc/sys/kernel/slicc_messages';
const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];
const LINE = /^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\] (.*)$/;
const JS = `export default async (ctx) => {
  const said = async (fn) => {
    try { return await fn(); } catch (err) { return err.code; }
  };
  const text = (bytes) => new TextDecoder().decode(bytes);
  const { mode, uid } = await ctx.fs.stat('${FILE}');
  const seen = [
    (mode & 0o777).toString(8), uid,
    await said(async () => text(await ctx.fs.readFile('${FILE}')).length > 0),
    await said(() => text(ctx.sync.fs.readFile('${FILE}')).length > 0),
  ];
  await ctx.write(1, JSON.stringify(seen));
};`;
const PYTHON = `import json, os
def said(fn):
    try: return fn()
    except OSError as e: return e.strerror
st = os.stat('${FILE}')
print(json.dumps([oct(st.st_mode & 0o777)[2:], st.st_uid, said(lambda: len(open('${FILE}').read()) > 0)]))
`;

for (const { name, options, js, skip } of HOSTS) {
  test(`the kernel keeps why an answer was an I/O error, for root to read (${name}, #3172)`, {
    timeout: 120_000,
    skip,
  }, async (t) => {
    const { kernel, saves } = await picked(t, {
      ...options,
      users: 'enforce',
      packages: PACKAGES,
    });
    await kernel.users.add({ name: 'ada' });
    await program(kernel, 'look', JS);
    await kernel.writeFile('/srv/look.py', PYTHON);
    const root = { user: 'root', cwd: MOUNT };
    const messages = async () => {
      const { status, stdout, stderr } = await kernel.run(['cat', FILE], root);
      assert.deepEqual([status, stderr], [0, '']);
      return stdout;
    };
    assert.equal(await messages(), '');
    await kernel.run(['cat', '/none'], root);
    assert.equal(await messages(), '', 'a file that is not there is no message');

    saves.fail = 'UnknownError';
    const { status } = await kernel.run(['bash', '-c', 'cat /etc/passwd > f'], root);
    assert.notEqual(status, 0);
    const [line, ...others] = (await messages()).trimEnd().split('\n');
    assert.deepEqual(others, []);
    const [, at, text] = line.match(LINE);
    assert.ok(Math.abs(Date.now() - Date.parse(at)) < 60_000);
    assert.match(text, /^(cat|bash)\[\d+\]: [a-z0-9-]+: .*\/f.*UnknownError: no space left/);

    await kernel.run(['bash', '-c', 'echo new > h; echo next'], root);
    assert.match(
      await messages(),
      /\] bash\[\d+\]: close: \/mnt\/kb\/h was not saved: .*UnknownError/
    );
    await kernel.run(['bash', '-c', 'exec 5>g; echo new >&5; kill -9 $$'], root);
    saves.fail = undefined;
    assert.match(await messages(), /\/g.*UnknownError: no space left/);

    const python = (user) => kernel.run(['python3', '/srv/look.py'], { user });
    assert.deepEqual(JSON.parse((await python('root')).stdout), ['400', 0, true]);
    assert.deepEqual(JSON.parse((await python('ada')).stdout), ['400', 0, 'Permission denied']);
    const ada = await kernel.run(['bash', '-c', `cat ${FILE}; echo $?`], { user: 'ada' });
    assert.equal(ada.stdout, '1\n');
    assert.match(ada.stderr, /Permission denied/);
    if (!js) return;
    const look = async (user) => JSON.parse((await kernel.run(['look'], { user })).stdout);
    assert.deepEqual(await look('root'), ['400', 0, true, true]);
    assert.deepEqual(await look('ada'), ['400', 0, 'EACCES', 'EACCES']);
  });
}

test('a full disk under / is a message too, and a connection with only folders reads none', async (t) => {
  const faults = [];
  const kernel = await createNodeKernel({
    users: 'enforce',
    root: faultyRoot(memoryRoot(), faults),
  });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils');
  await kernel.writeFile('/srv/old', 'old bytes');
  faults.push(...Array(20).fill(({ name }) => name === 'old'));
  const add = await kernel.run(['bash', '-c', 'echo more | dd of=/srv/old bs=1 seek=3'], {
    user: 'root',
  });
  assert.match(add.stderr, /No space left on device/);
  const { stdout } = await kernel.run(['cat', FILE], { user: 'root' });
  assert.match(stdout, /\] dd\[\d+\]: .*\/srv\/old.*QuotaExceededError: the quota is spent/);

  const folders = ['/srv', '/usr', '/bin', '/node_modules'];
  const client = await attachKernel(await kernel.connect({ user: 'root', folders }));
  const inside = await client.run(['cat', FILE], { cwd: '/srv' });
  assert.deepEqual([inside.status, inside.stdout], [1, '']);
  assert.match(inside.stderr, /Permission denied/);
});

test('a repeated message is kept once with its number, and the oldest go first', async () => {
  const { KernelMessages } = await import('../../src/kernel/messages.ts');
  let now = Date.UTC(2026, 11, 30);
  const messages = new KernelMessages(() => (now += 1000));
  const failed = (message, errno = 'EIO') => ({ ok: false, errno, message });
  const lines = () => messages.text().split('\n').slice(0, -1);
  messages.answered('cp', 7, { op: 'write', path: '/a' }, failed('EIO: /a (full\nof it)'));
  messages.answered('cp', 7, { op: 'write', path: '/a' }, failed('EIO: /a (full\nof it)'));
  assert.deepEqual(lines(), [
    '[2026-12-30T00:00:02.000Z] cp[7]: write: EIO: /a (full\\nof it) (2 times, first 2026-12-30T00:00:01.000Z)',
  ]);
  messages.answered('tty', 8, { op: 'fd-read' }, failed('EIO'));
  messages.answered('cat', 8, { op: 'open' }, failed('EACCES: /b', 'EACCES'));
  messages.answered('ls', 8, { op: 'stat' }, { ok: true, kind: 'void' });
  assert.equal(lines().length, 1);

  messages.unheard(Object.assign(new Error('/c was not saved'), { code: 'ENOSPC' }));
  messages.unheard(new Error('something else'));
  messages.unheard(undefined);
  assert.match(lines()[1], /\] kernel: \/c was not saved$/);
  messages.answered('sh', 9, { op: 'fd-close' }, failed('/c was not saved', 'ENOSPC'));
  assert.match(lines()[1], /\] sh\[9\]: fd-close: \/c was not saved$/);
  assert.equal(lines().length, 2);

  const settled = [null, { ok: true, kind: 'void' }, failed('EIO: /d')];
  messages.answered('js', 5, { op: 'async-settle' }, { ok: true, kind: 'json', json: settled });
  assert.match(lines()[2], /\] js\[5\]: async-settle: EIO: \/d$/);

  for (let i = 0; i < 300; i++)
    messages.answered('cp', 7, { op: 'read', path: `/${i}` }, failed('EIO: broken'));
  assert.equal(lines().length, 200);
  assert.match(lines()[0], /read \/100: EIO: broken$/);
  messages.answered('cp', 7, { op: 'read' }, failed('x'.repeat(5000)));
  assert.ok(lines().at(-1).length < 700);
});
