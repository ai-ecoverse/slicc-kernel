import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { installPackage } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

test('on the page, connect takes sudo: false, spawn: false and readonly: true, and leaves other connections of the user alone', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => typeof window.boot === 'function');
  await installPackage(page, 'wasm-bash');
  await installPackage(page, 'wasm-coreutils');
  const result = await page.evaluate(async () => {
    const { attachKernel, createKernel } = await import('/dist/index.js');
    let asked = 0;
    const kernel = await createKernel({
      root: await navigator.storage.getDirectory(),
      users: 'enforce',
      approve: () => {
        asked++;
        return 'deny';
      },
    });
    await kernel.users.add({ name: 'cone' });
    await kernel.run(
      [
        'bash',
        '-c',
        "printf 'NOPASSWD cone Cmnd *\\n' > /etc/sudoers.d/p && chmod 440 /etc/sudoers.d/p",
      ],
      { cwd: '/' }
    );
    const failure = (work) =>
      work.then(
        () => 'done',
        (err) => err.code ?? `${err.name}: ${err.message}`
      );
    const connect = async (limits) =>
      attachKernel(await kernel.connect({ user: 'cone', ...limits }));
    const sudo = async (client) => {
      const r = await client.run(['bash', '-c', '( sudo id -u ) & wait $!'], { cwd: '/tmp' });
      return [r.status, r.stdout, r.stderr];
    };
    const normal = await connect({});
    const noSudo = await connect({ sudo: false });
    const sudos = [await sudo(normal), await sudo(noSudo), await sudo(normal)];
    const noSpawn = await connect({ spawn: false });
    await noSpawn.fs.writeFile('/tmp/note', 'kept');
    const reader = await connect({ readonly: true });
    const got = {
      sudos,
      asked,
      spawn: await failure(noSpawn.run(['id'], { cwd: '/tmp' })),
      terminal: await failure(noSpawn.openTerminal(['id'], { cwd: '/tmp' })),
      read: await reader.fs.readText('/tmp/note'),
      write: await failure(reader.fs.writeFile('/tmp/note', '')),
      run: await failure(reader.run(['id'], { cwd: '/tmp' })),
      fetch: await failure(reader.fetch({ url: location.href, method: 'GET', headers: [] })),
      options: [
        await failure(kernel.connect({ sudo: 'no' })),
        await failure(kernel.connect({ spawn: 0 })),
        await failure(kernel.connect({ readonly: true, sudo: true })),
      ],
    };
    kernel.terminate();
    return got;
  });
  assert.deepEqual(result, {
    sudos: [
      [0, '0\n', ''],
      [1, '', 'sudo: not allowed: sudo is turned off for this connection\n'],
      [0, '0\n', ''],
    ],
    asked: 0,
    spawn: 'EPERM',
    terminal: 'EPERM',
    read: 'kept',
    write: 'EROFS',
    run: 'EPERM',
    fetch: 'EPERM',
    options: [
      'TypeError: connect: sudo must be true or false',
      'TypeError: connect: spawn must be true or false',
      "TypeError: connect: readonly can't be combined with sudo",
    ],
  });
});
