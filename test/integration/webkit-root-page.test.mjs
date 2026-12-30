import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const worker = '/webkit/worker.js';
const ROUNDS = 25;
const JS = `export default async function main(ctx) {
  const name = '/root/w/' + ctx.argv[1];
  for (const text of ['one', 'x'.repeat(100000), 'three']) await ctx.fs.writeFile(name, text);
  const file = await ctx.open(name, { write: true, append: true });
  await file.write(0, new TextEncoder().encode(' and more'));
  await file.close();
  return 0;
}`;
const PYTHON = `
import os, shutil, sys, threading
def work():
    for text in ('one', 'x' * 100000, 'three'):
        with open(sys.argv[1], 'w') as f: f.write(text)
    with open(sys.argv[1], 'a') as f: f.write(' and more')
    shutil.copyfile(sys.argv[1], sys.argv[1] + '.new')
    os.replace(sys.argv[1] + '.new', sys.argv[1])
if sys.argv[2:]:
    t = threading.Thread(target=work); t.start(); t.join()
else: work()
`;
const WHOLE = [
  'cd /root/w',
  `for i in $(seq ${ROUNDS}); do`,
  '  cp $ME shared || exit 1',
  '  cat shared > got.$ME || exit 3',
  '  [ "$(head -c $(wc -c < got.$ME) a | sum)" = "$(sum < got.$ME)" ] || exit 2',
  'done; echo whole',
].join('\n');
const ENDED =
  'cd /root/w; case $(sum < shared) in "$(sum < a)"|"$(sum < b)") echo whole;; *) wc -c < shared;; esac';

const streams = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const counts = new BroadcastChannel('webkit-streams');
        const seen = [];
        counts.onmessage = ({ data }) => seen.push(data.streams);
        counts.postMessage('ask');
        setTimeout(() => resolve(seen), 500);
      })
  );

const hidden = (page) =>
  page.evaluate(async () => {
    const top = await navigator.storage.getDirectory();
    const dir = await top.getDirectoryHandle('.slicc-unlinked').catch((err) => {
      if (err.name !== 'NotFoundError') throw err;
    });
    return dir ? Array.fromAsync(dir.keys()) : [];
  });

for (const [what, options] of [
  ['the default', {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ["blocking: 'async'", { blocking: 'async', emscripten: 'kernel' }],
])
  test(`with the handles of WebKit, two tabs write the same files without a stream, ${what} (#3093)`, {
    timeout: 600_000,
  }, async (t) => {
    const { page } = await booted(chrome, t, { worker });
    await page.evaluate(
      async (path, given) => {
        window.kernel.terminate();
        const more = { worker: new URL(path, location.href), holdFiles: true, ...given };
        await window.secondKernel(more, 'kernel');
      },
      worker,
      options
    );
    await installPackage(page, 'wasm-coreutils');
    await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
    await page.evaluate(async (source) => {
      const manifest = { name: 'jw', slicc: { commands: { jw: { abi: 'js', module: 'm.mjs' } } } };
      await window.opfs.write('node_modules/jw/package.json', JSON.stringify(manifest));
      await window.opfs.write('node_modules/jw/m.mjs', source);
    }, JS);
    const other = await peerTab(page, { worker });
    const run = (argv) => page.evaluate((a) => window.kernel.run(a), argv);
    assert.deepEqual(
      await sh(page, 'mkdir -p /root/w; cd /root/w; seq 40000 > a; seq 9 > b; : > shared'),
      ok()
    );
    const both = await Promise.all([sh(page, `ME=a\n${WHOLE}`), sh(other, `ME=b\n${WHOLE}`)]);
    assert.deepEqual(both, [ok('whole\n'), ok('whole\n')]);
    assert.deepEqual(await sh(page, ENDED), ok('whole\n'));
    const programs = [
      ['python3', '-c', PYTHON, '/root/w/py'],
      ['python3', '-c', PYTHON, '/root/w/thread', 'thread'],
      ...(options.blocking === 'async' ? [] : [['jw', 'js']]),
    ];
    for (const argv of programs) assert.deepEqual(await run(argv), ok());
    const names = programs.map((argv) =>
      argv
        .at(argv[0] === 'jw' ? 1 : 3)
        .split('/')
        .at(-1)
    );
    assert.deepEqual(
      await sh(other, `cd /root/w; cat ${names.join(' ')}`),
      ok('three and more'.repeat(names.length))
    );
    assert.deepEqual(await hidden(page), []);
    assert.deepEqual(await streams(page), [0, 0]);
  });
