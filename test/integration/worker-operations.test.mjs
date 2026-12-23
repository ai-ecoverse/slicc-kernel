import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { memoryRoot } from '../../dist/node.js';
import { serveKernel } from '../../src/serve.ts';

const entry = new URL('../../dist/node-process-worker.js', import.meta.url);
const FILES = {
  'node_modules/hello/package.json': JSON.stringify({
    slicc: { commands: { hello: { abi: 'js', module: 'main.mjs' } } },
  }),
  'node_modules/hello/main.mjs': `export default async (ctx) => {
  await ctx.write(1, 'hello from ' + ctx.cwd);
  return 3;
};`,
};

async function served(t) {
  const root = memoryRoot();
  for (const [path, text] of Object.entries(FILES)) {
    const parts = path.split('/');
    const name = parts.pop();
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await writable.write(text);
    await writable.close();
  }
  let started = 0;
  const { port1, port2 } = new MessageChannel();
  serveKernel(port2, {
    storage: async () => root,
    createWorker: () => {
      started++;
      const worker = new Worker(entry);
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
  port2.start();
  t.after(() => port1.close());
  let ids = 0;
  const ask = (message) =>
    new Promise((resolve) => {
      const id = ++ids;
      const output = [];
      const answered = (data) => {
        if (data.id !== id) return;
        if (data.bytes) output.push(data);
        if (!('result' in data) && !('error' in data)) return;
        port1.off('message', answered);
        resolve({ ...data, output });
      };
      port1.on('message', answered);
      port1.postMessage({ ...message, id });
    });
  const names = async () => {
    const found = [];
    for await (const name of root.keys()) found.push(name);
    return found.sort();
  };
  await ask({ op: 'init', metadata: false, media: false, ca: false });
  return { ask, names, started: () => started };
}

test('the page worker refuses an operation it does not know and starts nothing, whatever the message looks like, and still runs a program', async (t) => {
  const { ask, names, started } = await served(t);
  const before = await names();
  const argv = ['hello'];
  const options = { cwd: '/made', cwdMissing: 'create' };
  for (const [shape, message, named] of [
    ['flat', { op: 'later', argv, options }, 'later'],
    ['nested', { op: 'later', start: { kind: 'run', argv, options } }, 'later'],
    ['with a name of Object', { op: 'toString', argv, options }, 'toString'],
    ['no operation', { argv, options }, 'undefined'],
    ['an operation that is no text', { op: ['run'], argv, options }, 'run'],
  ]) {
    const { error, code, result, output } = await ask(message);
    assert.deepEqual(
      { error, code, result, output },
      { error: `ENOSYS: unknown op ${named}`, code: 'ENOSYS', result: undefined, output: [] },
      shape
    );
    assert.equal(started(), 0, shape);
    assert.deepEqual(await names(), before, shape);
  }
  const ran = await ask({ op: 'run', argv, options });
  assert.equal(ran.error, undefined);
  assert.equal(ran.result.status, 3);
  assert.equal(new TextDecoder().decode(ran.result.stdout), 'hello from /made');
  assert.deepEqual(
    ran.output.map(({ fd, bytes }) => [fd, new TextDecoder().decode(bytes)]),
    [[1, 'hello from /made']]
  );
  assert.equal(started(), 1);
  assert.deepEqual(await names(), [...before, 'made'].sort());
});
