import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inProcessMount } from '../../dist/driver.js';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { tmpfs } from '../../src/mount/tmpfs.ts';

const HOSTS = [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];
const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];
const CAPABILITIES = {
  ...Object.fromEntries(
    'checkedMkdir checkedCreate symlinks links chmod owners linkTimes ranges growth fifos'
      .split(' ')
      .map((name) => [name, true])
  ),
  attrTtl: 0,
};
const JSPI = typeof WebAssembly.Suspending === 'function';
const python = (look, open = "os.chdir('a')") => [
  'python3',
  '-c',
  `import os, socket
${open}
open('/mnt/m/ready', 'w').close()
missed = i = 0
while i < 4 or not os.path.exists('/mnt/m/stop'):
  i += 1
  try: ${look}
  except FileNotFoundError: missed += 1
print(missed, os.path.exists('/mnt/m/a/f'))`,
];
const bash = (look) => [
  'bash',
  '-c',
  `cd a; echo > /mnt/m/ready; missed=0; i=0
until [ $i -gt 3 ] && [ -e /mnt/m/stop ]; do i=$((i + 1)); ${look} || missed=$((missed + 1)); done 2> /dev/null
[ -e /mnt/m/a/f ] && old=True || old=False; echo $missed $old`,
];
const PROGRAMS = {
  'bash reads a file': bash('read -r x < f'),
  'bash writes a file': bash('echo x > g$i'),
  'cat reads a file': bash('cat f > /dev/null'),
  'rm -r removes a folder': bash('{ mkdir d && echo > d/x && rm -r d; }'),
  'Python opens a file': python("os.close(os.open('f', os.O_RDONLY))"),
  'Python makes a file': python("open('n%d' % i, 'w').close()"),
  'Python connects to a socket': python(
    "c = socket.socket(socket.AF_UNIX); c.connect('s'); c.close(); l.accept()[0].close()",
    "os.chdir('a'); l = socket.socket(socket.AF_UNIX); l.bind('s'); l.listen(9)"
  ),
  'Python makes a file through a directory descriptor': python(
    "os.close(os.open('n%d' % i, os.O_WRONLY | os.O_CREAT, 0o644, dir_fd=d))",
    "d = os.open('a', os.O_RDONLY)"
  ),
  'a JS program reads a file': ['looker', 'async'],
  'a JS program reads a file synchronously': ['looker', 'sync'],
};
const LOOKER = `export default async (ctx) => {
  const { fs } = ctx.argv[1] === 'sync' ? ctx.sync : ctx;
  await ctx.fs.writeFile('/mnt/m/ready', '');
  let missed = 0;
  let i = 0;
  while (i < 4 || !(await ctx.fs.exists('/mnt/m/stop'))) {
    i++;
    try {
      await fs.readFile('f');
      if (!(await fs.exists('f'))) missed++;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      missed++;
    }
  }
  const old = await fs.exists('/mnt/m/a/f');
  await ctx.write(1, missed + (old ? ' True' : ' False') + '\\n');
};`;

async function booted(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of PACKAGES) {
    const base = fileURLToPath(
      new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url)
    );
    for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const to = `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`;
      await kernel.writeFile(to, await readFile(file));
    }
  }
  const command = {
    name: 'looker',
    slicc: { commands: { looker: { abi: 'js', module: 'm.mjs' } } },
  };
  await kernel.writeFile('/node_modules/looker/package.json', JSON.stringify(command));
  await kernel.writeFile('/node_modules/looker/m.mjs', LOOKER);
  await kernel.users.add({ name: 'cone' });
  const handlers = tmpfs();
  const { rename } = handlers;
  handlers.rename = async (...args) => {
    await sleep(250);
    await rename(...args);
    await sleep(250);
  };
  await kernel.run(['mkdir', '-p', '/mnt/m'], { cwd: '/' });
  await kernel.mount(
    inProcessMount(
      { type: 'slow', source: 'none', target: '/mnt/m' },
      { handlers, capabilities: CAPABILITIES }
    )
  );
  await kernel.run(['chown', 'cone', '/mnt/m'], { cwd: '/' });
  return attachKernel(await kernel.connect({ user: 'cone' }));
}

for (const [host, options] of HOSTS)
  test(`a program that works in a folder finds its files while the folder is renamed once, and not at the old name after${host}`, {
    timeout: 240_000,
    skip: options.blocking && !JSPI ? 'JSPI unavailable' : false,
  }, async (t) => {
    const { fs, run } = await booted(t, options);
    for (const [name, argv] of Object.entries(PROGRAMS)) {
      if (options.blocking && argv[0] === 'looker') continue;
      await fs.mkdir('/mnt/m/a');
      await fs.writeFile('/mnt/m/a/f', 'text\n');
      const cwd = argv[0] === 'looker' ? '/mnt/m/a' : '/mnt/m';
      const running = run([...argv], { cwd });
      while (!(await fs.exists('/mnt/m/ready'))) await sleep(5);
      await fs.rename('/mnt/m/a', '/mnt/m/b');
      await sleep(250);
      await fs.writeFile('/mnt/m/stop', '');
      const { status, stdout, stderr } = await running;
      assert.deepEqual([name, status, stdout, stderr], [name, 0, '0 False\n', '']);
      await run(['bash', '-c', 'rm -rf b ready stop'], { cwd: '/mnt/m' });
    }
  });
