import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 300_000 };

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
      await readFile(file)
    );
  }
}

const PROGRAM = `export default async function main(ctx) {
  const { fs, sync } = ctx;
  const text = (b) => new TextDecoder().decode(b).trim();
  const id = (s) => [s.ino, s.mode, s.uid, s.gid, s.isDirectory, s.isSymbolicLink].join(':');
  const code = async (step) => {
    try {
      await step();
      return 'ok';
    } catch (e) {
      return e.code;
    }
  };
  const out = [];
  for (const [link, target] of [
    ['/proc/self/cwd', ctx.cwd],
    ['/proc/self/root', '/'],
    ['/proc/' + ctx.pid + '/cwd', ctx.cwd],
  ]) {
    const want = id(await fs.stat(target));
    out.push(
      [
        id(await fs.stat(link)) === want,
        id(sync.fs.stat(link)) === want,
        (await fs.stat(link)).isDirectory,
        (await fs.lstat(link)).isSymbolicLink,
        sync.fs.lstat(link).mode.toString(8),
        (await fs.readlink(link)) === target,
        await code(() => fs.mkdir(link, { recursive: true })),
        await code(() => sync.fs.mkdir(link, { recursive: true })),
        await code(() => fs.mkdir(link, { recursive: false })),
      ].join(' ')
    );
  }
  const calls = () => Number(text(sync.fs.readFile('/proc/sys/kernel/slicc_fs_calls')));
  const span = (op) => {
    const before = calls();
    try {
      op();
    } catch {}
    return calls() - before;
  };
  const idle = span(() => {});
  const cost = (op) => span(op) - idle;
  out.push(
    [
      cost(() => sync.fs.stat('/proc/self/status')),
      cost(() => sync.fs.stat('/proc/self')),
      cost(() => sync.fs.lstat('/proc/self/cwd')),
      cost(() => sync.fs.readlink('/proc/self/cwd')),
      cost(() => sync.fs.stat('/proc/self/cwd')),
      cost(() => sync.fs.stat('/proc/self/root')),
    ].join(' ')
  );
  await ctx.write(1, out.join('\\n') + '\\n');
}
`;

const SHOWN = 'true true true true 120777 true ok ok EROFS';

test(
  'JS programs: a followed stat of /proc/self/cwd and /proc/self/root answers for the directory they lead to, as in WASIX, so mkdir -p of them succeeds (#2718)',
  TIMEOUT,
  async (t) => {
    const kernel = await createNodeKernel({
      users: 'enforce',
      devices: {
        open() {
          throw new Error('no port in this test');
        },
      },
    });
    t.after(() => kernel.terminate());
    await kernel.users.add({ name: 'cone' });
    await kernel.writeFile(
      '/node_modules/jsmagic/package.json',
      JSON.stringify({
        name: 'jsmagic',
        slicc: { commands: { jsmagic: { abi: 'js', module: 'main.mjs' } } },
      })
    );
    await kernel.writeFile('/node_modules/jsmagic/main.mjs', PROGRAM);
    for (const [user, cwd] of [
      [undefined, '/root'],
      ['cone', '/home/cone'],
    ]) {
      const r = await kernel.run(['jsmagic'], { cwd, ...(user && { user }) });
      assert.deepEqual(
        { status: r.status, stdout: r.stdout.split('\n'), stderr: r.stderr },
        { status: 0, stdout: [SHOWN, SHOWN, SHOWN, '0 0 0 0 1 1', ''], stderr: '' },
        cwd
      );
    }
  }
);

const PY = [
  'import os',
  "for link, target in (('/proc/self/cwd', '.'), ('/proc/self/root', '/')):",
  '    s, d = os.stat(link), os.stat(target)',
  '    os.makedirs(link, exist_ok=True)',
  '    print((s.st_ino, s.st_mode, s.st_uid) == (d.st_ino, d.st_mode, d.st_uid), oct(os.lstat(link).st_mode))',
].join('\n');

test(
  'WASIX, a control: a followed stat of /proc/self/cwd and /proc/self/root answers for the directory they lead to, so os.makedirs of them succeeds',
  TIMEOUT,
  async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce' });
    t.after(() => kernel.terminate());
    await kernel.users.add({ name: 'cone' });
    await install(kernel, 'wasix-python');
    for (const [user, cwd] of [
      [undefined, '/root'],
      ['cone', '/home/cone'],
    ]) {
      const r = await kernel.run(['python3', '-c', PY], { cwd, ...(user && { user }) });
      assert.deepEqual(r, { status: 0, stdout: 'True 0o120777\nTrue 0o120777\n', stderr: '' }, cwd);
    }
  }
);
