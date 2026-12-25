import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { installPackage } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

test('on the page, a connection with folders finds only what is in them, and keeps nothing else', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => typeof window.boot === 'function');
  await installPackage(page, 'wasm-bash');
  await installPackage(page, 'wasm-coreutils');
  const result = await page.evaluate(async () => {
    const { attachKernel, createKernel } = await import('/dist/index.js');
    const kernel = await createKernel({
      root: await navigator.storage.getDirectory(),
      users: 'enforce',
    });
    await kernel.users.add({ name: 'cone' });
    const setup = [
      'mkdir -p /srv/work/in /srv/other',
      'echo inside > /srv/work/in/file',
      'echo secret > /srv/other/secret',
      'ln -s /srv/other/secret /srv/work/out',
      'ln -s in/file /srv/work/near',
      'chown -R cone /srv/work /srv/other',
    ].join(' && ');
    await kernel.run(['bash', '-c', setup], { cwd: '/' });
    const code = (work) =>
      work.then(
        (value) => (value instanceof Uint8Array ? new TextDecoder().decode(value) : 'done'),
        (err) => err.code ?? `${err.name}: ${err.message}`
      );
    const folders = ['/srv/work', '/usr', '/bin', '/node_modules'];
    const client = await attachKernel(await kernel.connect({ user: 'cone', folders }));
    const run = async (script) => {
      const r = await client.run(['bash', '-c', script], { cwd: '/srv/work' });
      return r.stdout;
    };
    const got = {
      supports: kernel.supports('connect-folders'),
      root: await client.fs.readdir('/'),
      near: await code(client.fs.readFile('/srv/work/near')),
      out: await code(client.fs.readFile('/srv/work/out')),
      read: await run('cat near out /srv/other/secret /etc/passwd; ls /srv; ls -d /tmp /home'),
      write: await run(
        'echo x > out; echo x > /srv/new; echo x > /tmp/new; (echo kept > in/new; cat in/new) & wait $!'
      ),
      held: await run('exec 3< in/new; rm in/new; cat <&3; echo a > in/a; mv in/a in/b; cat in/b'),
      mount: await code(client.mount({ type: 'tmpfs', source: 'none', target: '/srv/work/in' })),
      options: await code(kernel.connect({ folders: 'srv' })),
    };
    const after = await kernel.run(['bash', '-c', 'cat /srv/other/secret; ls /srv'], { cwd: '/' });
    kernel.terminate();
    return { ...got, after: after.stdout };
  });
  assert.deepEqual(result, {
    supports: true,
    root: ['bin', 'node_modules', 'srv', 'usr'],
    near: 'inside\n',
    out: 'ENOENT',
    read: 'inside\nwork\n',
    write: 'kept\n',
    held: 'kept\na\n',
    mount: 'EPERM',
    options: "TypeError: connect: folders must be a list of absolute paths without '..'",
    after: 'secret\nother\nwork\n',
  });
});
