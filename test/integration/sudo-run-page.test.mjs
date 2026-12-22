import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { installPackage } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

async function shellPage(t) {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => typeof window.boot === 'function');
  await installPackage(page, 'wasm-bash');
  await installPackage(page, 'wasm-coreutils');
  return page;
}

test('on the page, kernel.sudoRun runs a request the approver denied, as root, with its output in a file the caller owns, and relays a refusal', async (t) => {
  const page = await shellPage(t);
  const result = await page.evaluate(async () => {
    const { createKernel } = await import('/dist/index.js');
    const asked = [];
    const kernel = await createKernel({
      root: await navigator.storage.getDirectory(),
      users: 'enforce',
      approve: (req) => {
        asked.push(req);
        return 'deny';
      },
    });
    await kernel.users.add({ name: 'cone', groups: ['sudo'] });
    const cone = { cwd: '/home/cone', user: 'cone' };
    await kernel.run(['bash', '-c', 'sudo id -u'], { ...cone, tag: 'scoop-x' });
    const [req] = asked;
    const run = await kernel.sudoRun(req, { stdout: '/home/cone/id.out', tag: 'sudo-run:1' });
    const ended = await run.ended;
    const shown = await kernel.run(['bash', '-c', "cat id.out; stat -c '%U %a' id.out"], cone);
    const refused = await kernel.sudoRun({ ...req, uid: 7 }).then(
      () => undefined,
      (err) => [err.code, err.message]
    );
    const audit = (await kernel.sudoAudit()).map((line) => line.match(/ ; (DENIED|REPLAY)=/)[1]);
    kernel.terminate();
    return { same: run.pgid === run.pid, ended, out: shown.stdout, refused, audit };
  });
  assert.deepEqual(result, {
    same: true,
    ended: { status: 0 },
    out: '0\ncone 600\n',
    refused: ['EPERM', 'sudo: cone is no longer uid 7'],
    audit: ['DENIED', 'REPLAY', 'DENIED'],
  });
});

test('on the page, kernel.sudoRun with a link to itself at its stdout or stderr path fails with ELOOP, starts nothing and leaves the link in place', async (t) => {
  const page = await shellPage(t);
  const results = await page.evaluate(async () => {
    const { attachKernel, createKernel } = await import('/dist/index.js');
    const asked = [];
    const kernel = await createKernel({
      root: await navigator.storage.getDirectory(),
      users: 'enforce',
      approve: (req) => {
        asked.push(req);
        return 'deny';
      },
    });
    await kernel.users.add({ name: 'cone', groups: ['sudo'] });
    const client = await attachKernel(await kernel.connect({ tag: 'agent' }));
    const cone = (script) =>
      kernel.run(['bash', '-c', script], { cwd: '/home/cone', user: 'cone' });
    await cone("sudo bash -c 'echo > /home/cone/ran; sleep 60'");
    const results = [];
    for (const stream of ['stdout', 'stderr']) {
      const files = { stdout: '/home/cone/a.out', stderr: '/home/cone/a.err' };
      const link = `/home/cone/self-${stream}`;
      const { status } = await cone(`ln -sT ${link} ${link}`);
      const tag = `sudo-run:${stream}`;
      const code = await client.sudoRun(asked[0], { ...files, [stream]: link, tag }).then(
        () => 'started',
        (err) => err.code
      );
      const running = (await client.ps()).filter((p) => p.tags?.includes(tag)).length;
      const left = await cone(`readlink ${link}; ls ran`);
      results.push({ status, code, running, left: left.stdout });
    }
    await client.close();
    kernel.terminate();
    return results;
  });
  assert.deepEqual(results, [
    { status: 0, code: 'ELOOP', running: 0, left: '/home/cone/self-stdout\n' },
    { status: 0, code: 'ELOOP', running: 0, left: '/home/cone/self-stderr\n' },
  ]);
});
