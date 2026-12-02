import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

const SPAWNER = `export default async function main(ctx) {
  for (const file of ctx.argv.slice(1)) {
    try {
      const child = await ctx.spawn({ argv: [file] });
      await ctx.write(1, 'spawned ' + (await child.wait()).status + '\\n');
    } catch (err) {
      await ctx.write(1, (err.code ?? err.message) + '\\n');
    }
  }
}
`;

for (const users of ['off', 'enforce']) {
  test(`a direct launch walks its proc root and initial task directories (users: ${users})`, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-coreutils');
    if (users === 'enforce') await kernel.users.add({ name: 'cone' });
    const opts = { cwd: '/tmp', ...(users === 'enforce' ? { user: 'cone' } : {}) };
    const out = [];
    for (const dir of [
      '/proc/self/root',
      '/proc/self/root/..',
      '/proc//./self//./root',
      '/proc/self/task/../../..',
      '/proc/self/task/1/../../../..',
    ]) {
      const r = await kernel.run([`${dir}/bin/echo`, 'ok'], opts);
      out.push([r.status, r.stdout, r.stderr]);
    }
    assert.deepEqual(out, Array(5).fill([0, 'ok\n', '']));
    await kernel.writeFile('/tmp/interpreted', '#!/proc/self/root/bin/true\n', { mode: 0o755 });
    assert.equal((await kernel.run(['/tmp/interpreted'], opts)).status, 0);
    assert.equal(
      (await kernel.run(['ln', '-s', '/proc/self/root', '/tmp/root-link'], opts)).status,
      0
    );
    const alias = await kernel.run(['/tmp/root-link/bin/echo', 'ok'], opts);
    assert.deepEqual([alias.status, alias.stdout], [0, 'ok\n'], alias.stderr);
    const absent = await kernel.run(['/proc/self/task/999/../../../../bin/true'], opts);
    assert.equal(absent.status, 127, absent.stderr);
  });

  test(`running a directory fails as on Linux: EACCES, "Is a directory", 126 (users: ${users})`, async (t) => {
    const kernel = await createNodeKernel({
      users,
      devices: {
        open() {
          throw new Error('not opened');
        },
      },
    });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await kernel.writeFile(
      '/node_modules/spawner/package.json',
      JSON.stringify({
        name: 'spawner',
        slicc: { commands: { spawner: { abi: 'js', module: 'main.mjs' } } },
      })
    );
    await kernel.writeFile('/node_modules/spawner/main.mjs', SPAWNER);
    await kernel.run(['mkdir', '-p', '/tmp/dd'], { cwd: '/' });
    const sh = await kernel.run(['bash', '-c', '/tmp/dd; echo $?; /tmp/missing; echo $?'], {
      cwd: '/',
    });
    assert.equal(sh.stdout, '126\n127\n');
    assert.match(sh.stderr, /\/tmp\/dd: Is a directory/);
    assert.match(sh.stderr, /\/tmp\/missing: No such file or directory/);
    const js = await kernel.run(['spawner', '/tmp/dd', '/tmp/missing'], { cwd: '/' });
    assert.equal(js.stdout, 'EACCES\nENOENT\n');
    const direct = await kernel.run(['/tmp'], { cwd: '/' });
    assert.equal(direct.status, 126);
    assert.match(direct.stderr, /\/tmp: Is a directory/);
    assert.equal((await kernel.run(['/tmp/missing'], { cwd: '/' })).status, 127);
    assert.deepEqual(await kernel.run(['bash', '-c', '/proc/../bin/echo ok'], { cwd: '/' }), {
      status: 0,
      stdout: 'ok\n',
      stderr: '',
    });
    assert.equal((await kernel.run(['/dev/serial/../../bin/true'])).status, 127);
    await kernel.devices.add({ path: 'ttyUSB0', links: ['exec-test'] });
    for (const command of [
      '/proc/self/../../bin/true',
      '/sys/class/../../bin/true',
      '/dev/pts/../../bin/true',
      '/dev/fd/../../../bin/true',
      '/dev/serial/by-id/../../../bin/true',
    ]) {
      const direct = await kernel.run([command]);
      assert.equal(direct.status, 0, command + ': ' + direct.stderr);
    }
    assert.equal((await kernel.run(['/dev/fd/../../bin/true'])).status, 127);
    const paths = await kernel.run([
      'spawner',
      '/proc/self/../../bin/true',
      '/proc/sys/../../bin/true',
      '/proc/missing/../../bin/true',
      '/proc/meminfo/../../bin/true',
    ]);
    assert.equal(paths.stdout, 'spawned 0\nspawned 0\nENOENT\nENOTDIR\n', paths.stderr);
    const proc = await kernel.run([
      'spawner',
      '/proc/self/root/bin/true',
      '/proc/self/task/1/../../../../bin/true',
      '/proc/self/exe/../bin/true',
    ]);
    assert.equal(proc.stdout, 'spawned 0\nspawned 0\nENOTDIR\n', proc.stderr);
  });
}
