import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asyncProcessEntry } from '../../dist/async-process.js';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { createNodeKernel } from '../../src/node.ts';
import { diskFolder } from './disk-folder.mjs';
import { install } from './packages.mjs';
import { KB, PACKAGE, PROGRAMS, SAID } from './picked-return-programs.mjs';
import { gate } from './waking-clock.mjs';

const LIMIT = 3000;
const SPEC = { type: 'fsa', source: 'none', target: KB };
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done) => {
  while (!(await done())) await later(100);
};
const worker = new URL('./source-worker.mjs', import.meta.url);

for (const [how, options, names] of [
  ['Emscripten in its glue', { worker }, Object.keys(PROGRAMS)],
  ["emscripten: 'kernel'", { worker, emscripten: 'kernel' }, ['shell']],
  [
    'the async host',
    { blocking: 'async', emscripten: 'kernel', asyncProcess: { inline: asyncProcessEntry } },
    ['python', 'thread', 'shell'],
  ],
])
  test(`with ${how}, programs with files open in a picked folder that fails and comes back hear of what was lost, and nothing of it is saved (#3144)`, {
    timeout: 120_000,
    skip:
      options.blocking === 'async' &&
      typeof WebAssembly.Suspending !== 'function' &&
      'needs WebAssembly.Suspending',
  }, async (t) => {
    let launcher;
    const { mount } = Launcher.prototype;
    t.mock.method(Launcher.prototype, 'mount', function (...args) {
      launcher = this;
      return mount.apply(this, args);
    });
    const kernel = await createNodeKernel({ root: memoryRoot(), ...options });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
    for (const [name, text] of Object.entries(PACKAGE))
      await kernel.writeFile(`/node_modules/jw/${name}`, text);
    await kernel.writeFile(`${KB}/.keep`, '');
    await kernel.mount({ type: 'tmpfs', source: 'none', target: KB });
    await kernel.umount(KB);
    launcher.mounts.deps.timeoutMs = LIMIT;
    await kernel.mount(SPEC);
    const disk = diskFolder({ ignoresCase: false });
    await launcher.insert(KB, disk.handle);
    for (const name of ['slow', ...names]) await kernel.writeFile(`${KB}/${name}`, 'old');
    const file = Object.getPrototypeOf(await disk.handle.getFileHandle('slow'));
    const { createWritable } = file;
    const answer = gate();
    file.createWritable = async function (...args) {
      if (this.name === 'slow') await answer.closed;
      return createWritable.apply(this, args);
    };
    const state = async () => (await kernel.mounts()).find(({ target }) => target === KB).state;
    const flags = async (kind) => {
      const { stdout } = await kernel.run(['bash', '-c', 'ls /tmp'], { cwd: '/' });
      return stdout.split('\n').filter((name) => name.startsWith(kind)).length === names.length;
    };
    const running = names.map(async (name) => [
      name,
      await kernel.run(PROGRAMS[name], { cwd: '/' }),
    ]);
    await until(() => flags('ready-'));
    const slow = assert.rejects(kernel.writeFile(`${KB}/slow`, 'late'), { code: 'EIO' });
    await until(async () => (await state()) === 'failed');
    await slow;
    await kernel.writeFile('/tmp/gone', '');
    await until(() => flags('told-'));
    await until(() => names.every((name) => launcher.mounts.writing(`${KB}/${name}`)?.lost));
    assert.equal(await state(), 'failed');
    answer.open();
    await until(async () => (await state()) === 'ok');
    await kernel.writeFile('/tmp/back', '');
    for (const [name, { status, stdout, stderr }] of await Promise.all(running)) {
      assert.deepEqual({ name, status, stdout }, { name, status: 0, stdout: SAID[name] }, stderr);
      assert.equal(disk.tree()[name], 'again', name);
    }
  });
