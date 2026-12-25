import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { queryObjects } from 'node:v8';
import { createNodeKernel } from '../../dist/node.js';

const EXCLTEST = new URL('fixtures/excltest/', import.meta.url);
const PYTHON = new URL('../../node_modules/@ai-ecoverse/wasix-python/', import.meta.url);
const NO_JSPI = typeof WebAssembly.Suspending !== 'function';

const PY = [
  'import os, threading, time',
  'def work():',
  "    open('/tmp/ready', 'w').close()",
  "    while not os.path.exists('/tmp/done'): time.sleep(0.02)",
  "    print('fresh', flush=True)",
  'def outer():',
  '    inner = threading.Thread(target=work)',
  '    inner.start()',
  '    inner.join()',
  't = threading.Thread(target=outer)',
  't.start()',
  't.join()',
].join('\n');

const WASI = ['excltest', 'watch', '/tmp/f', '/tmp/ready', '/tmp/done'];

async function install(kernel, from, to) {
  const base = fileURLToPath(from);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`${to}/${relative(base, file)}`, await readFile(file));
  }
}

const memories = () => queryObjects(WebAssembly.Memory, { format: 'count' });
const AT_START = memories();

const exists = (kernel, path) =>
  kernel.readFile(path).then(
    () => true,
    () => false
  );

for (const [name, options, source, target, argv] of [
  ['a WASI thread', {}, EXCLTEST, '/node_modules/excltest', WASI],
  [
    'a WASIX thread and the thread it starts',
    {},
    PYTHON,
    '/node_modules/@ai-ecoverse/wasix-python',
    ['python3', '-c', PY],
  ],
  [
    'a WASI thread on the async host',
    { blocking: 'async' },
    EXCLTEST,
    '/node_modules/excltest',
    WASI,
  ],
]) {
  test(`the kernel holds no program memory while ${name} runs, and the thread runs to its end`, {
    skip: options.blocking === 'async' && NO_JSPI,
  }, async (t) => {
    const kernel = await createNodeKernel(options);
    t.after(() => kernel.terminate());
    await install(kernel, source, target);
    await kernel.writeFile('/tmp/f', 'a');
    let ended = false;
    const run = kernel.run(argv, { cwd: '/' }).finally(() => {
      ended = true;
    });
    while (!ended && !(await exists(kernel, '/tmp/ready'))) await sleep(20);
    assert.equal(ended, false, 'the thread is running');
    const held = memories() - AT_START;
    await kernel.writeFile('/tmp/f', 'bbb');
    await kernel.writeFile('/tmp/done', '');
    assert.deepEqual(await run, { status: 0, stdout: 'fresh\n', stderr: '' });
    assert.equal(held, 0);
  });
}

const FAILS = `
import { readFile } from 'node:fs/promises';
import { queryObjects } from 'node:v8';
import { Worker } from 'node:worker_threads';
const { createNodeKernel } = await import(process.argv[2]);
const memories = () => queryObjects(WebAssembly.Memory, { format: 'count' });
const kernel = await createNodeKernel();
for (const file of ['package.json', 'bin/excltest.wasm']) {
  await kernel.writeFile('/node_modules/excltest/' + file, await readFile(new URL(file, process.argv[3])));
}
await kernel.writeFile('/tmp/f', 'a');
const failed = Promise.withResolvers();
setInterval(() => {}, 1000);
process.on('uncaughtException', (err) => failed.resolve(err.message));
const { postMessage } = Worker.prototype;
Worker.prototype.postMessage = function (message, transfer) {
  if (message?.type === 'wasm-thread-init') throw new Error('the start was not sent');
  return postMessage.call(this, message, transfer);
};
const before = memories();
let ended = false;
kernel.run(${JSON.stringify(WASI)}, { cwd: '/' }).then(() => { ended = true; }, () => { ended = true; });
const why = await failed.promise;
await new Promise((resolve) => setTimeout(resolve, 0));
console.log(JSON.stringify({ why, ended, held: memories() - before }));
kernel.terminate();
process.exit(0);
`;

test('a thread whose start could not be sent leaves no program memory in the kernel', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-thread-memory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'fails.mjs');
  await writeFile(script, FAILS);
  const dist = new URL('../../dist/node.js', import.meta.url).href;
  const r = spawnSync(process.execPath, [script, dist, EXCLTEST.href], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    why: 'the start was not sent',
    ended: false,
    held: 0,
  });
});
