import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { WORKER_POLICY } from '../../dist/index.js';
import { launch } from './chrome.mjs';
import { installPackage } from './kernel.mjs';

const WORKERS = ['kernel', 'process', 'driver'];
const PACKAGE = JSON.stringify({
  slicc: {
    commands: { netcalls: { abi: 'js', module: 'main.mjs' } },
    filesystems: { notes: { module: 'notes.mjs' } },
  },
});
const PROGRAM = `export default async function main(ctx) {
  const code = (e) => e?.cause?.code ?? e?.code ?? String(e);
  const tried = (work) => work.then(() => 'reached', code);
  const out = {
    fetch: await tried(ctx.fetch('https://requests.test/')),
    websocket: await tried(ctx.websocket('wss://sockets.test/')),
    tcp: await tried(ctx.net.connect({ host: '192.0.2.7', port: 80 })),
    file: await ctx.fs.writeFile('/tmp/note', 'kept').then(() => ctx.fs.readFile('/tmp/note')).then((b) => new TextDecoder().decode(b)),
  };
  await ctx.write(1, JSON.stringify(out));
}`;
const DRIVER = `const bytes = new TextEncoder().encode('from the driver');
export default function () {
  return {
    capabilities: { ranges: true },
    handlers: {
      async getattr(p) {
        if (p === '/') return { kind: 'directory', size: 0, mtime: 0, mode: 0o40755 };
        if (p === '/note') return { kind: 'file', size: bytes.length, mtime: 0, mode: 0o100644 };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      async readdir() { return [{ name: 'note', kind: 'file' }]; },
      async open() { return 1; },
      async read(h, o, n) { return bytes.slice(o, o + n); },
      async release() {},
    },
  };
}
`;
const chrome = await launch();
const served = new Set();
let server;

before(async () => {
  server = createServer(async (req, res) => {
    const { status, headers, body } = await fetch(new URL(req.url, chrome.url));
    const script = WORKERS.find((name) => req.url === `/dist/${name}-worker.js`);
    if (script) served.add(script);
    res.writeHead(status, {
      ...Object.fromEntries(headers),
      ...(script ? { 'content-security-policy': WORKER_POLICY } : {}),
    });
    for await (const chunk of body ?? []) res.write(chunk);
    res.end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
});

after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await chrome.close();
});

test('on the page, with each worker script served as declared, network: false keeps programs off the network and other connections as they are', async (t) => {
  const page = await chrome.page(t);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.until(() => typeof window.boot === 'function');
  await installPackage(page, 'wasm-bash');
  await installPackage(page, 'wasm-coreutils');
  const got = await page.evaluate(
    async ({ policy, manifest, program, driver }) => {
      const { attachKernel, createKernel } = await import('/dist/index.js');
      const { fakeUplink } = await import('/dist/testing.js');
      await window.opfs.write('node_modules/netcalls/package.json', manifest);
      await window.opfs.write('node_modules/netcalls/main.mjs', program);
      await window.opfs.write('node_modules/netcalls/notes.mjs', driver);
      const calls = [];
      const refused = (name) => () => {
        calls.push(name);
        return Promise.reject(new Error('mock'));
      };
      const traits = {
        manualRedirects: true,
        encodedBodies: false,
        maxRequestBody: 1,
        websocket: true,
      };
      const inner = fakeUplink({
        routes: { prefixes: [], exit: true },
        peers: { '192.0.2.7:80': (peer) => peer.end() },
      });
      const uplink = {
        ...inner,
        dial: (request) => {
          calls.push('dial');
          return inner.dial(request);
        },
      };
      const make = async (more) =>
        createKernel({
          root: await navigator.storage.getDirectory(),
          users: 'enforce',
          network: {
            transport: { traits, fetch: refused('fetch'), websocket: refused('websocket') },
            uplink,
          },
          ...more,
        });
      const failure = (work) =>
        work.then(
          () => 'done',
          (err) => [err.name, err.code]
        );
      const none = await make({});
      const undeclared = [
        none.supports('connect-network-false'),
        await failure(none.connect({ network: false })),
      ];
      none.terminate();
      const kernel = await make({
        workerPolicy: { kernel: policy, process: policy, driver: policy },
      });
      await kernel.users.add({ name: 'cone' });
      await kernel.run(['mkdir', '-p', '/mnt/notes'], { cwd: '/' });
      await kernel.mount({ type: 'notes', source: 'none', target: '/mnt/notes' });
      const run = async (client) => {
        const calling = await client.run(['netcalls'], { cwd: '/tmp' });
        const shell = await client.run(
          ['bash', '-c', '( : < /dev/tcp/192.0.2.7/80 ) 2>/dev/null; echo $?; cat /mnt/notes/note'],
          { cwd: '/tmp' }
        );
        return { js: JSON.parse(calling.stdout), shell: shell.stdout, calls: calls.splice(0) };
      };
      const limited = await attachKernel(await kernel.connect({ user: 'cone', network: false }));
      const normal = await attachKernel(await kernel.connect({ user: 'cone' }));
      const request = { url: 'https://requests.test/', method: 'GET', headers: [] };
      const result = {
        undeclared,
        supported: kernel.supports('connect-network-false'),
        limited: await run(limited),
        normal: await run(normal),
        fetch: await failure(limited.fetch(request)),
        dial: await failure(limited.dial({ port: 3128 })),
      };
      kernel.terminate();
      return result;
    },
    { policy: WORKER_POLICY, manifest: PACKAGE, program: PROGRAM, driver: DRIVER }
  );
  assert.deepEqual([...served].sort(), ['driver', 'kernel', 'process']);
  assert.deepEqual(got.undeclared, [false, ['NetworkPolicyError', 'EPERM']]);
  assert.equal(got.supported, true);
  const off = 'ENETUNREACH';
  assert.deepEqual(got.limited, {
    js: { fetch: off, websocket: off, tcp: off, file: 'kept' },
    shell: '1\nfrom the driver',
    calls: [],
  });
  assert.deepEqual(got.normal.calls, ['fetch', 'websocket', 'dial', 'dial']);
  assert.equal(got.normal.js.tcp, 'reached');
  assert.equal(got.normal.shell, '0\nfrom the driver');
  for (const refused of [got.fetch, got.dial]) assert.equal(refused[1], 'EPERM');
});
