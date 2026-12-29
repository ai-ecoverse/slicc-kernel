import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { FSA_CAPABILITIES, removableMedium } from '../../src/mount/fsa.ts';
import { diskFolder } from './disk-folder.mjs';
import { HOSTS, install, program } from './packages.mjs';

const TIMEOUT = { timeout: 170_000 };
const MOUNT = '/mnt/kb';
const TEXT = 'one\ntwo\n';

const inMedium = (disk) => {
  const medium = removableMedium(() => {});
  medium.insert(disk.handle);
  return medium.handlers;
};

const python = (call) => [
  'python3',
  '-c',
  `import os, shutil
try: ${call}('A.md', 'a.md'); print('done')
except Exception as err: print(type(err).__name__)`,
];
const sh = (script) => ['bash', '-c', script];
const SAME = /'A.md' and 'a.md' are the same file/;

const REFUSED = [
  ['cp', ['cp', 'A.md', 'a.md'], SAME],
  ['cp -f', ['cp', '-f', 'A.md', 'a.md'], SAME],
  ['cp --remove-destination', ['cp', '--remove-destination', 'A.md', 'a.md'], SAME],
  ['install', ['install', 'A.md', 'a.md'], SAME],
  ['cat >>', sh('cat A.md >> a.md'), /A.md: input file is output file/],
  ['mv', ['mv', 'A.md', 'a.md'], SAME],
  ['shutil.copy', python('shutil.copy'), /^SameFileError\n$/],
  ['shutil.copyfile', python('shutil.copyfile'), /^SameFileError\n$/],
];

const RENAMED = [
  ['mv in two steps', sh('mv A.md other && mv other a.md')],
  ['git mv', ['git', 'mv', 'A.md', 'a.md'], 'git init -q; git add A.md'],
  ['os.rename', python('os.rename')],
  ['shutil.move', python('shutil.move')],
];

const RENAME_JS = `export default async (ctx) => {
  await ctx.fs.rename('A.md', 'a.md');
};`;

for (const { name, options, js, skip } of HOSTS)
  test(`in a picked folder on a disk that ignores case, no program loses a file by copying or moving it onto its other spelling (${name}, #3038)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const kernel = await createNodeKernel({ root: memoryRoot(), ...options });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasm-git', 'wasix-python');
    if (js) await program(kernel, 'rename', RENAME_JS);
    await kernel.writeFile(`${MOUNT}/.keep`, '');
    let folders = 0;
    const run = async (argv, before = '') => {
      const target = `${MOUNT}/${folders++}`;
      await kernel.writeFile(`${target}/.keep`, '');
      const disk = diskFolder();
      await kernel.mount(
        inProcessMount(
          { type: 'picked', source: 'none', target },
          { capabilities: FSA_CAPABILITIES, handlers: inMedium(disk) }
        )
      );
      await kernel.run(sh(`printf '${TEXT}' > A.md; ${before}`), { cwd: target });
      const { status, stdout, stderr } = await kernel.run(argv, { cwd: target });
      const { '.git': _, ...files } = disk.tree();
      return { status, said: stdout + stderr, files };
    };
    for (const [label, argv, said] of REFUSED) {
      const r = await run(argv);
      assert.match(r.said, said, label);
      assert.deepEqual(r.files, { 'A.md': TEXT }, label);
    }
    for (const [label, argv, before] of [
      ...RENAMED,
      ...(js ? [['a JS program', ['rename']]] : []),
    ]) {
      const r = await run(argv, before);
      assert.equal(r.status, 0, `${label}: ${r.said}`);
      assert.deepEqual(r.files, { 'a.md': TEXT }, label);
    }
  });

async function put(folder, name, text) {
  const writable = await (await folder.getFileHandle(name, { create: true })).createWritable();
  await writable.write(text);
  await writable.close();
}

async function files(options) {
  const disk = diskFolder(options);
  const fs = inMedium(disk);
  const number = async (path) => (await fs.getattr(path)).ino;
  const create = async (path) =>
    fs.release(
      await fs.open(path, { write: true, create: true, truncate: false, exclusive: false })
    );
  return { disk, fs, number, create };
}

test('a file has one inode number under every spelling, and keeps it through a rename (#3038)', async () => {
  const { disk, fs, number, create } = await files();
  await create('/A.md');
  const first = await number('/a.md');
  assert.equal(await number('/A.md'), first);
  assert.deepEqual(
    (await fs.readdir('/')).map(({ name, attr }) => [name, attr.ino]),
    [['A.md', first]]
  );
  disk.forgetCalls();
  await number('/a.md');
  assert.deepEqual([disk.calls.values, disk.calls.getFileHandle], [undefined, undefined]);
  await fs.rename('/A.md', '/a.md');
  assert.deepEqual([await number('/A.md'), await number('/a.md')], [first, first]);
  await fs.rename('/A.md', '/b.md');
  assert.equal(await number('/B.md'), first);
  await create('/a.md');
  assert.notEqual(await number('/A.md'), first);
  await fs.rename('/a.md', '/B.md');
  assert.notEqual(await number('/b.md'), first);
});

test('a change made on the computer leaves a file its inode number, also when it is replaced or only its case changes there (#3038)', async () => {
  const { disk, number, create } = await files();
  await create('/A.md');
  const first = await number('/a.md');
  await put(disk.handle, 'A.md', 'changed');
  assert.deepEqual([await number('/A.md'), await number('/a.md')], [first, first]);
  await disk.handle.removeEntry('A.md');
  await put(disk.handle, 'a.md', 'another file');
  assert.deepEqual([await number('/A.md'), await number('/a.md')], [first, first]);
});

test('on a disk that keeps case apart, two files have two inode numbers, also when one comes back (#3038)', async () => {
  const { disk, fs, number, create } = await files({ ignoresCase: false });
  await create('/A.md');
  await create('/a.md');
  assert.notEqual(await number('/a.md'), await number('/A.md'));
  await create('/B.md');
  await number('/B.md');
  await disk.handle.removeEntry('B.md');
  await sleep(150);
  await create('/b.md');
  const other = await number('/b.md');
  await put(disk.handle, 'B.md', 'back');
  await sleep(150);
  assert.notEqual(await number('/B.md'), other);
  await fs.rename('/A.md', '/a.md');
  assert.deepEqual(disk.tree(), { 'B.md': 'back', 'a.md': '', 'b.md': '' });
});
