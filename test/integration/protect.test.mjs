import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const ATTEMPTS = [
  'echo new > /opt/agent/a.txt',
  'echo more >> /opt/agent/a.txt',
  'touch /opt/agent/b.txt',
  'mkdir /opt/agent/d',
  'rm /opt/agent/a.txt',
  'rm -rf /opt',
  'mv /opt/agent/a.txt /tmp/a.txt',
  'mv /tmp/x.txt /opt/agent/x.txt',
  'chmod 777 /opt/agent/a.txt',
  'ln -s /tmp/x.txt /opt/agent/l',
  'ln -sf /opt/agent/a.txt /tmp/via && echo through > /tmp/via',
  'ln -sfn /opt/agent /tmp/dir && echo through > /tmp/dir/a.txt',
  'truncate -s 0 /opt/agent/a.txt',
];

test('a protected prefix is read-only for every process, root included, and for a client, through symlinks too', async (t) => {
  const { page, bash, run } = await booted(chrome, t, {
    protect: { paths: ['/opt/agent'], writers: ['bios-installer'] },
  });
  await page.evaluate(() => window.opfs.write('opt/agent/a.txt', 'kept\n'));
  await bash('echo x > /tmp/x.txt', { cwd: '/' });
  for (const script of ATTEMPTS) {
    const r = await bash(`${script}; echo "rc=$?"`, { cwd: '/' });
    assert.notEqual(r.stdout.trim().split('\n').pop(), 'rc=0', `${script}: ${JSON.stringify(r)}`);
  }
  assert.match(
    (await bash('echo new > /opt/agent/a.txt', { cwd: '/' })).stderr,
    /Read-only file system/
  );
  const direct = await run(['jstest', 'files', 'big.bin'], { cwd: '/opt/agent' });
  assert.notEqual(direct.status, 0, JSON.stringify(direct));
  const linked = await run(['jstest', 'files', '/tmp/via'], { cwd: '/' });
  assert.notEqual(linked.status, 0, JSON.stringify(linked));
  const client = await page.evaluate(async () => {
    const c = await window.attachKernel(await window.kernel.connect());
    const tried = await c.fs.writeFile('/opt/agent/c.txt', 'x').then(
      () => 'written',
      (e) => e.code
    );
    const free = await c.fs.writeFile('/tmp/c.txt', 'x').then(() => 'written');
    c.close();
    return { tried, free };
  });
  assert.deepEqual(client, { tried: 'EROFS', free: 'written' });
  assert.deepEqual(
    await bash('cat /opt/agent/a.txt; ls /opt/agent', { cwd: '/' }),
    ok('kept\na.txt\n')
  );
  assert.equal(await page.evaluate(() => window.opfs.read('opt/agent/a.txt')), 'kept\n');
  assert.deepEqual(
    await bash('echo free > /tmp/free.txt && cat /tmp/free.txt', { cwd: '/' }),
    ok('free\n')
  );
  await page.evaluate(() => window.opfs.write('opt/agent/page.txt', 'the page writes\n'));
  assert.deepEqual(await bash('cat /opt/agent/page.txt', { cwd: '/' }), ok('the page writes\n'));
  assert.deepEqual(
    await bash(
      'echo w > /opt/agent/a.txt && bash -c "mkdir /opt/agent/d" && cat /opt/agent/a.txt',
      {
        cwd: '/',
        tag: 'bios-installer',
      }
    ),
    ok('w\n')
  );
  assert.equal(await page.evaluate(() => window.opfs.read('opt/agent/a.txt')), 'w\n');
  assert.deepEqual(
    await bash('cat /opt/agent/a.txt; ls /opt/agent', { cwd: '/' }),
    ok('w\na.txt\nd\npage.txt\n')
  );
  const other = await bash('rm -r /opt/agent/d; echo "rc=$?"', { cwd: '/', tag: 'Bios-Installer' });
  assert.equal(other.stdout.trim(), 'rc=1');
});

test('on the OPFS root a client connected with a writer tag removes, renames and links under a protected path, while one without it gets EROFS and a writer bound to a user still needs write permission (#2541)', async (t) => {
  const { page, read, list, exists } = await booted(chrome, t, {
    protect: { paths: ['/opt/agent'], writers: ['bios-installer'] },
  });
  const got = await page.evaluate(async () => {
    const code = (p) =>
      p.then(
        () => 'ok',
        (e) => e.code
      );
    await window.kernel.users.add({ name: 'cone' });
    const open = async (options) => window.attachKernel(await window.kernel.connect(options));
    const writer = await open({ tag: 'bios-installer' });
    const plain = await open({ tag: 'agent' });
    const cone = await open({ user: 'cone', tag: 'bios-installer' });
    await writer.fs.mkdir('/opt/agent/d/sub');
    await writer.fs.mkdir('/opt/agent/e');
    for (const name of ['a', 'b', 'c', 'sub/f'])
      await writer.fs.writeFile(`/opt/agent/d/${name}`, name);
    const refused = [
      await code(plain.fs.rm('/opt/agent/d/a')),
      await code(plain.fs.rename('/opt/agent/d/b', '/opt/agent/e/b')),
      await code(plain.fs.symlink('c', '/opt/agent/d/l')),
      await code(cone.fs.rm('/opt/agent/d/a')),
      await code(cone.fs.rename('/opt/agent/d/b', '/opt/agent/e/b')),
      await code(cone.fs.symlink('c', '/opt/agent/d/l')),
    ];
    const done = [
      await code(writer.fs.rm('/opt/agent/d/a')),
      await code(writer.fs.rm('/opt/agent/d/sub')),
      await code(writer.fs.rename('/opt/agent/d/b', '/opt/agent/e/b')),
      await code(writer.fs.symlink('c', '/opt/agent/d/l')),
      await writer.fs.readlink('/opt/agent/d/l'),
      new TextDecoder().decode(await writer.fs.readFile('/opt/agent/d/l')),
    ];
    for (const client of [writer, plain, cone]) client.close();
    return { refused, done };
  });
  assert.deepEqual(got, {
    refused: ['EROFS', 'EROFS', 'EROFS', 'EACCES', 'EACCES', 'EACCES'],
    done: ['ok', 'ok', 'ok', 'ok', 'c', 'c'],
  });
  assert.deepEqual(await list('opt/agent/d'), ['c']);
  assert.deepEqual(await list('opt/agent/e'), ['b']);
  assert.equal(await read('opt/agent/e/b'), 'b');
  assert.equal(await exists('opt/agent/d/a'), false);
});

test('a program whose files differ from the hashes the page knows does not run, and one that matches does, asked once', async (t) => {
  const fixture = await readFile(new URL('./fixtures/jstest/bin/echo.mjs', import.meta.url));
  const digest = createHash('sha256').update(fixture).digest('hex');
  const echo = '/node_modules/jstest/bin/echo.mjs';
  const { page, bash, run } = await booted(chrome, t, {
    protect: { paths: ['/node_modules/jstest'], hashes: { [echo]: digest } },
  });
  assert.equal((await run(['jsecho', 'a'])).status, 0);
  assert.equal((await run(['jsecho', 'b'])).status, 0);
  assert.deepEqual((await page.evaluate(() => window.integrityAsked)).sort(), [
    echo,
    '/node_modules/jstest/package.json',
  ]);
  await page.evaluate(() =>
    window.opfs.write('node_modules/jstest/bin/echo.mjs', 'export default () => 7;\n')
  );
  const refused = await bash('jsecho c; echo "rc=$?"', { cwd: '/' });
  assert.equal(refused.stdout, 'rc=126\n');
  assert.match(refused.stderr, /Permission denied/);
  const denied = await run(['jsecho', 'd']).then(
    () => 'ran',
    (e) => e.message
  );
  assert.match(denied, /integrity check failed: \/node_modules\/jstest\/bin\/echo\.mjs/);
});
