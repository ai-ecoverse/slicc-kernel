import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { VfsNode } from '../../src/kernel/vfs-file.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { install } from './cut-guests.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const PATH = '/tmp/f';
const OLD = 'o'.repeat(900);
const MINE = 'm'.repeat(800);
const THEIRS = 't'.repeat(800);
const LONGER = 'l'.repeat(70_000);
const TURN_MS = 15;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const JS = `export default async function main(ctx) {
  if (ctx.argv[1] === 'whole') await ctx.fs.writeFile('${PATH}', '${MINE}');
  else {
    const file = await ctx.open('${PATH}', { read: true, write: true });
    await file.write(100, new TextEncoder().encode('${MINE.slice(100)}'));
    await file.close();
  }
  return 0;
}`;
const PYTHON = `
import os, sys
if sys.argv[1] == 'whole':
    with open('${PATH}', 'w') as f: f.write('${MINE}')
else:
    fd = os.open('${PATH}', os.O_RDWR)
    os.pwrite(fd, b'${MINE.slice(100)}', 100)
    os.close(fd)
`;

async function tabs(t, { options = {}, packages = [], js = false }) {
  let at;
  const root = memoryRoot();
  Object.defineProperty(root, 'directoryIdAt', { value: undefined });
  const folder = await root.getDirectoryHandle('tmp', { create: true });
  const get = folder.getFileHandle.bind(folder);
  const hooked = new WeakSet();
  folder.getFileHandle = async (name, ...rest) => {
    const file = await get(name, ...rest);
    if (name !== 'f' || hooked.has(file)) return file;
    hooked.add(file);
    const { getFile, createWritable } = file;
    const step = async () => at?.();
    file.createWritable = async (...args) => {
      await step();
      return createWritable.apply(file, args);
    };
    file.getFile = async () => {
      await step();
      const was = await getFile.call(file);
      const part = (blob) => ({
        name,
        size: blob.size,
        lastModified: was.lastModified,
        slice: (...range) => part(blob.slice(...range)),
        arrayBuffer: async () => {
          await step();
          const now = await getFile.call(file);
          if (now.size !== was.size || now.lastModified !== was.lastModified)
            throw new DOMException('the file has changed', 'NotReadableError');
          return blob.arrayBuffer();
        },
      });
      return part(was);
    };
    return file;
  };
  const channel = `slicc-kernel-dirs:write-${crypto.randomUUID()}`;
  setTestRootChannel(channel);
  const kernel = await createNodeKernel({ root, ranged: true, ...options }).finally(() =>
    setTestRootChannel(undefined)
  );
  void t.after(() => kernel.terminate());
  const peer = new OpfsFs(root, new MemoryMeta(), channel, { ranged: true });
  await peer.peers().joined();
  for (const name of packages) await install(kernel, name);
  if (js) {
    const manifest = { name: 'jw', slicc: { commands: { jw: { abi: 'js', module: 'm.mjs' } } } };
    await kernel.writeFile('/node_modules/jw/package.json', JSON.stringify(manifest));
    await kernel.writeFile('/node_modules/jw/m.mjs', JS);
  }
  return { kernel, peer, onLook: (look) => (at = look) };
}

const shell = (what) => [
  'bash',
  '-c',
  what === 'whole'
    ? `printf ${MINE} > ${PATH}`
    : `printf ${MINE.slice(100)} | dd of=${PATH} bs=100 seek=1 conv=notrunc status=none`,
];
const TOOLS = ['wasm-bash', 'wasm-coreutils'];
const HOSTS = [
  ['a program with its glue', { packages: TOOLS }, shell],
  ["emscripten: 'kernel'", { packages: TOOLS, options: { emscripten: 'kernel' } }, shell],
  [
    'the async host',
    { packages: TOOLS, options: { emscripten: 'kernel', blocking: 'async' } },
    shell,
  ],
  ['a WASIX program', { packages: ['wasix-python'] }, (what) => ['python3', '-c', PYTHON, what]],
  ['a JS program', { js: true }, (what) => ['jw', what]],
];

const KINDS = {
  whole: 'writes a whole file',
  part: 'writes into a file',
};

for (const [host, setUp, argv] of HOSTS)
  for (const [kind, does] of Object.entries(KINDS))
    for (const [again, often, held] of [
      [1, 'writes it once'],
      [4, 'writes it four times in a row'],
      [4, 'has it open and writes it four times in a row', true],
    ])
      test(`${host} ${does} while another tab ${often}, at any step: never ESTALE (#3160)`, {
        timeout: 300_000,
        skip: setUp.options?.blocking === 'async' && !JSPI && 'this Node has no JSPI',
      }, async (t) => {
        const { kernel, peer, onLook } = await tabs(t, setUp);
        if (held) await peer.announceHolds([[PATH, undefined]], [], true);
        for (const theirs of [THEIRS, LONGER])
          for (let step = 1; ; step++) {
            await kernel.writeFile(PATH, OLD);
            let looks = 0;
            let done = Promise.resolve();
            let busy = false;
            onLook(async () => {
              if (busy || ++looks < step || looks >= step + again) return;
              busy = true;
              done = done.then(() => peer.writeFile(PATH, theirs));
              await Promise.race([done, pause(TURN_MS)]);
              busy = false;
            });
            const { status, stderr } = await kernel.run(argv(kind));
            onLook(undefined);
            await done;
            const where = `${theirs.length} bytes at step ${step}: ${stderr.slice(-300)}`;
            assert.equal(status, 0, where);
            const text = new TextDecoder().decode(await kernel.readFile(PATH));
            if (kind !== 'part' && theirs === THEIRS)
              assert.ok([MINE, THEIRS].includes(text), where);
            assert.match(text, /^(o*|t*|l*)(m*)(o*|t*|l*)$/, where);
            if (looks < step) break;
          }
      });

test('a file that is kept for its descriptor right after another tab has written it is kept whole (#3160)', async () => {
  const [root, meta, channel] = [memoryRoot(), new MemoryMeta(), `write-${crypto.randomUUID()}`];
  Object.defineProperty(root, 'directoryIdAt', { value: undefined });
  const [mine, peer] = [0, 1].map(() => new OpfsFs(root, meta, channel, { ranged: true }));
  await mine.peers().joined();
  await mine.writeFile('/f', OLD);
  const node = new VfsNode(mine, '/f');
  assert.equal(await node.size(), OLD.length);
  await peer.writeFile('/f', LONGER);
  await pause(110);
  await node.keep();
  assert.equal(new TextDecoder().decode(await node.pread(LONGER.length, 0)), LONGER);
});
