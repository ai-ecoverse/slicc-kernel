import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { createNodeKernel } from '../../dist/node.js';
import { serveKernel } from '../../src/serve.ts';
import { namedRoot, namedStore, nodeAt } from './named-root.mjs';

const TIMEOUT = { timeout: 60_000 };
const PROCESS = new URL('../../dist/node-process-worker.js', import.meta.url);
const START = 'abc';
const WRITTEN = 'abcdefghi';
const LOG = '/data/log';
const MORE_THAN_KEPT = 4200;
const MAIN = {
  grow: `export default async (ctx) => {
  const file = await ctx.open('${LOG}', { write: true, append: true });
  const child = await ctx.spawn({ argv: ['say'], stdout: file.fd });
  const { status } = await child.wait();
  await file.close();
  return status;
};`,
  say: `export default async (ctx) => {
  for (const text of ['def', 'ghi']) await ctx.write(1, text);
  return 0;
};`,
};
const FILES = Object.fromEntries([
  [LOG, START],
  ...Object.entries(MAIN).flatMap(([name, main]) => [
    [
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } }),
    ],
    [`/node_modules/${name}/main.mjs`, main],
  ]),
]);

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

async function rootWhoseHandlesAloneHoldTheirOpens(t, meanwhile = async () => {}) {
  const store = namedStore();
  const root = namedRoot(store);
  const { constructor: Handle } = await root.getFileHandle('first', { create: true });
  await root.removeEntry('first');
  const opens = [];
  const lost = Promise.withResolvers();
  const answer = async (weak, name, open) => {
    await meanwhile(name);
    for (let i = 0; i < 3; i++) {
      await turn();
      gc();
    }
    const handle = weak.deref();
    if (handle) handle.waiting[open]();
    else lost.resolve(`never came back: the file handle of ${name} was collected during its open`);
  };
  const { createSyncAccessHandle } = Handle.prototype;
  Handle.prototype.createSyncAccessHandle = function (options) {
    const { promise, resolve } = Promise.withResolvers();
    this.waiting ??= [];
    const open = this.waiting.push(() => resolve(createSyncAccessHandle.call(this, options))) - 1;
    opens.push(this.path);
    void answer(new WeakRef(this), this.path, open);
    return promise;
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'FileSystemFileHandle');
  globalThis.FileSystemFileHandle = Handle;
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'FileSystemFileHandle', before);
    else delete globalThis.FileSystemFileHandle;
  });
  const back = async (what, work) => {
    const outcome = await Promise.race([work.then(() => 'came back'), lost.promise]);
    assert.equal(`${what} ${outcome}`, `${what} came back`);
    return work;
  };
  const text = (path) => new TextDecoder().decode(nodeAt(store, path).bytes);
  return { root, opens, back, text };
}

const isTrial = (path) => path.startsWith('/.slicc-room-');

async function put(root, files) {
  for (const [path, text] of Object.entries(files)) {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await writable.write(text);
    await writable.close();
  }
}

test(
  'the write of a program comes back although garbage is collected during its open, after more files were read than the kernel keeps handles of',
  TIMEOUT,
  async (t) => {
    let kernel;
    let read = 0;
    const readMany = async (name) => {
      if (name !== LOG) return;
      while (read < MORE_THAN_KEPT) await kernel.readFile(`/many/${read++}`);
    };
    const { root, opens, back, text } = await rootWhoseHandlesAloneHoldTheirOpens(t, readMany);
    const many = Array.from({ length: MORE_THAN_KEPT }, (_, i) => [`/many/${i}`, '']);
    await put(root, { ...FILES, ...Object.fromEntries(many) });
    kernel = await createNodeKernel({ root, ranged: true, users: 'off' });
    t.after(() => kernel.terminate());
    const ran = await back('the write', kernel.run(['grow']));
    assert.deepEqual(ran, { status: 0, stdout: '', stderr: '' });
    assert.equal(text(LOG), WRITTEN);
    assert.ok(opens.includes(LOG), opens.join());
    assert.equal(read, MORE_THAN_KEPT);
  }
);

test(
  'a kernel with users starts although garbage is collected during each open',
  TIMEOUT,
  async (t) => {
    const { root, opens, back } = await rootWhoseHandlesAloneHoldTheirOpens(t);
    const kernel = await back(
      'the start',
      createNodeKernel({ root, ranged: true, users: 'enforce' })
    );
    t.after(() => kernel.terminate());
    assert.ok(opens.some(isTrial), opens.join());
  }
);

function served(t, root) {
  const { port1, port2 } = new MessageChannel();
  serveKernel(port2, {
    storage: async () => root,
    syncAccess: true,
    createWorker: () => {
      const worker = new Worker(PROCESS);
      t.after(() => worker.terminate());
      return {
        postMessage: (message, transfer) => worker.postMessage(message, transfer),
        addEventListener: (type, handler) =>
          worker.on(type, (data) =>
            handler(type === 'message' ? { data } : { message: String(data), preventDefault() {} })
          ),
        removeEventListener: () => undefined,
        terminate: () => void worker.terminate(),
      };
    },
    locks: null,
  });
  t.after(() => port1.close());
  let ids = 0;
  return (message) =>
    new Promise((resolve, reject) => {
      const id = ++ids;
      let stdout = '';
      port1.on('message', (data) => {
        if (data.id !== id) return;
        if (data.bytes) stdout += new TextDecoder().decode(data.bytes);
        if ('error' in data) reject(new Error(data.error));
        if ('result' in data) resolve({ result: data.result, stdout });
      });
      port1.postMessage({ ...message, id });
    });
}

test(
  "the page's kernel: a write that asks for free space comes back although garbage is collected during each open",
  TIMEOUT,
  async (t) => {
    const { root, opens, back, text } = await rootWhoseHandlesAloneHoldTheirOpens(t);
    await put(root, FILES);
    const ask = served(t, root);
    await ask({ op: 'init', metadata: false, media: false, ca: false });
    const ran = await back('the write', ask({ op: 'run', argv: ['grow'], options: {} }));
    assert.equal(ran.stdout, '', JSON.stringify(ran));
    assert.equal(text(LOG), WRITTEN);
    assert.ok(opens.includes(LOG), opens.join());
    assert.ok(opens.some(isTrial), opens.join());
  }
);
