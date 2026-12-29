import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './chrome.mjs';
import { hostfsProxy } from './hostfs-proxy.mjs';
import { booted, installPackage } from './kernel.mjs';
import { releasedKernel } from './released-kernel.mjs';

const FILES = 1000;
const ROUNDS = 4;

async function released() {
  const { version, tarball } = await releasedKernel();
  const dir = await mkdtemp(join(tmpdir(), 'slicc-released-'));
  await writeFile(join(dir, 'k.tgz'), tarball);
  execFileSync('tar', ['xzf', join(dir, 'k.tgz'), '-C', dir]);
  const to = fileURLToPath(new URL('./page/released-dist', import.meta.url));
  await rm(to, { recursive: true, force: true });
  await rename(join(dir, 'package/dist'), to).catch(() =>
    execFileSync('cp', ['-R', join(dir, 'package/dist'), to])
  );
  return version;
}

export async function measure(t, kind) {
  const version = await released();
  const chrome = await launch();
  t.after(() => chrome.close());
  const dir = await mkdtemp(join(tmpdir(), 'slicc-cost-'));
  await mkdir(dir, { recursive: true });
  const proxy = await hostfsProxy({ folders: { project: dir }, capabilities: { ranges: true } });
  t.after(() => proxy.close());
  const kernels = [];
  for (const [name, options] of [
    [`released ${version}`, { worker: '/released-dist/kernel-worker.js' }],
    ['this branch', {}],
  ]) {
    const { page, bash } = await booted(chrome, t, options);
    await installPackage(page, 'wasm-coreutils');
    await page.evaluate(
      (p) => {
        window.hostfsProxy = p;
      },
      { url: proxy.url, key: proxy.key }
    );
    const made = await bash(
      `mkdir -p /mnt/x /srv/many; for i in $(seq ${FILES}); do echo "file $i" > /srv/many/f$i; done; ls /srv/many | wc -l`,
      { cwd: '/' }
    );
    assert.equal(made.stdout.trim(), String(FILES), made.stderr);
    if (kind === 'fsa') {
      await page.evaluate(() => window.opfs.write('picked/.keep', ''));
      await page.evaluate(() =>
        window.kernel.mount({ type: 'fsa', source: 'none', target: '/mnt/x' })
      );
      await page.evaluate(() => window.insertPending(0));
    } else
      await page.evaluate(() =>
        window.kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/x' })
      );
    kernels.push({ name, page, times: { cp: [], one: [], sync: [] } });
  }
  const timed = async (page, script) => {
    const { ms, r } = await page.evaluate(async (line) => {
      const began = performance.now();
      const result = await window.kernel.run(['bash', '-c', line], { cwd: '/' });
      return { ms: performance.now() - began, r: result };
    }, script);
    assert.equal(r.status, 0, r.stderr);
    return Math.round(ms);
  };
  for (let round = 0; round < ROUNDS; round++)
    for (const [at, { page, times }] of kernels.entries()) {
      times.cp.push(await timed(page, `cp -r /srv/many /mnt/x/k${at}r${round}`));
      times.one.push(await timed(page, `for i in $(seq 200); do echo $i > /mnt/x/e${at}-$i; done`));
      times.sync.push(
        await timed(
          page,
          `for i in $(seq 50); do dd if=/srv/many/f1 of=/mnt/x/s${at}-$i conv=fsync status=none; done`
        )
      );
    }
  for (const { name, times } of kernels)
    console.log(`COST ${kind} ${name}: ${JSON.stringify(times)}`);
}
