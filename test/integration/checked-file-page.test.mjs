import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { installPackage } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

test('on OPFS, a change checks the rights of the file it acts on', {
  timeout: 180_000,
}, async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => typeof window.boot === 'function');
  await installPackage(page, 'wasm-bash');
  await installPackage(page, 'wasm-coreutils');
  const said = await page.evaluate(async () => {
    const { attachKernel, createKernel } = await import('/dist/index.js');
    const kernel = await createKernel({
      root: await navigator.storage.getDirectory(),
      users: 'enforce',
    });
    for (const name of ['cone', 'alice']) await kernel.users.add({ name });
    const setup = [
      'mkdir -p /srv/w; cd /srv/w; printf mine > mine; printf alice > alice; printf root > root',
      'chown cone . mine; chown alice alice; chmod 600 alice',
    ].join('; ');
    await kernel.run(['bash', '-c', setup], { cwd: '/' });
    const code = (work) =>
      work.then(
        (value) => (value instanceof Uint8Array ? new TextDecoder().decode(value) : 'ok'),
        (err) => err.code
      );
    const said = [];
    for (const limits of [{}, { folders: ['/srv/w', '/usr', '/bin', '/etc', '/node_modules'] }]) {
      const client = await attachKernel(await kernel.connect({ user: 'cone', ...limits }));
      const { fs } = client;
      const at = (name) => `/srv/w/${name}`;
      const files = [
        await code(fs.writeFile(at('mine'), 'mine')),
        ...(await Promise.all(
          ['mine', 'alice', 'root'].map((name) => code(fs.readFile(at(name))))
        )),
        ...(await Promise.all(['alice', 'root'].map((name) => code(fs.writeFile(at(name), 'x'))))),
        await code(fs.rename(at('mine'), at('moved'))),
        await code(fs.rename(at('moved'), at('mine'))),
      ];
      const script =
        'cp mine copy && chmod 640 copy && mv copy moved && stat -c "%U %a" moved && rm moved; cat alice; echo x > root; chmod 640 root';
      const shell = await client.run(['bash', '-c', `exec 2>&1; ${script}`], { cwd: '/srv/w' });
      said.push({ files, shell: shell.stdout.trim().split('\n') });
    }
    const kept = await kernel.run(['bash', '-c', 'cat alice root; stat -c " %U %a" alice root'], {
      cwd: '/srv/w',
    });
    kernel.terminate();
    return { said, kept: kept.stdout };
  });
  assert.equal(said.said.length, 2);
  for (const { files, shell } of said.said) {
    assert.deepEqual(files, ['ok', 'mine', 'EACCES', 'root', 'EACCES', 'EACCES', 'ok', 'ok']);
    assert.equal(shell.length, 4, shell.join('\n'));
    assert.equal(shell[0], 'cone 640');
    assert.match(shell[1], /alice.*Permission denied/);
    assert.match(shell[2], /root.*Permission denied/);
    assert.match(shell[3], /root.*Operation not permitted/);
  }
  assert.equal(said.kept, 'aliceroot alice 600\n root 644\n');
});
