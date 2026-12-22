import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const HOST = '192.0.2.7';
const TAG = 'synthetic-tag';
const PACKAGE = JSON.stringify({
  slicc: { commands: { asker: { abi: 'js', module: 'main.mjs' } } },
});
const PROGRAM = `export default async function main(ctx) {
  await ctx.fetch('https://requests.test/').catch(() => undefined);
  await ctx.websocket('wss://sockets.test/feed').catch(() => undefined);
  await (await ctx.net.connect({ host: '${HOST}', port: 80 })).close();
  await ctx.write(1, String(ctx.pid));
}`;

const chrome = await launch();
after(() => chrome.close());

test('the fetch, websocket, dial and udp hooks on the page get the calling process through the worker, and a client cannot claim one', async (t) => {
  const { page } = await booted(chrome, t);
  const got = await page.evaluate(
    async ({ host, tag, manifest, program }) => {
      const { attachKernel } = await import('/dist/index.js');
      const { fakeUplink } = await import('/dist/testing.js');
      const bytes = async (path) => (await fetch(`/fixtures/udptest/${path}`)).arrayBuffer();
      await window.opfs.write('node_modules/asker/package.json', manifest);
      await window.opfs.write('node_modules/asker/main.mjs', program);
      for (const path of ['package.json', 'bin/udptest.wasm'])
        await window.opfs.write(`node_modules/udptest/${path}`, await bytes(path));
      const calls = [];
      const inner = fakeUplink({
        routes: { prefixes: [], exit: true },
        peers: { [`${host}:80`]: (peer) => peer.end() },
        datagrams: { [`${host}:9`]: (sent) => sent },
      });
      const uplink = {
        ...inner,
        dial: (request, caller) => {
          calls.push(['dial', caller]);
          return inner.dial(request);
        },
        udp: (request, caller) => {
          calls.push(['udp', caller]);
          return inner.udp(request);
        },
      };
      const transport = {
        traits: {
          manualRedirects: true,
          encodedBodies: false,
          maxRequestBody: 1024,
          websocket: true,
        },
        fetch: (_, owner, stamp, caller) => {
          calls.push(['fetch', caller, owner, stamp === undefined]);
          return Promise.reject(new Error('mock'));
        },
        websocket: (_, owner, caller) => {
          calls.push(['websocket', caller, owner]);
          return Promise.reject(new Error('mock'));
        },
      };
      await window.secondKernel({ users: 'enforce', network: { transport, uplink } }, 'asked');
      const kernel = window.asked;
      await kernel.users.add({ name: 'worker' });
      const worker = (await kernel.users.list()).find(({ name }) => name === 'worker');
      const client = await attachKernel(await kernel.connect({ user: 'worker', tag }));
      const run = async (...argv) => String((await client.run(argv, { cwd: '/tmp' })).stdout);
      const pid = Number(await run('asker'));
      const sent = await run(
        'bash',
        '-c',
        `udptest client ${host} 9 hello > /tmp/reply & echo $!; wait; cat /tmp/reply`
      );
      const processes = calls.splice(0);
      const forged = { pid: 1, ppid: 0, uid: 0, gid: 0, groups: [0], users: 'enforce' };
      const signal = new AbortController().signal;
      await client.transport
        .websocket({ url: 'wss://sockets.test/', protocols: [], headers: [], signal }, 1, forged)
        .catch(() => undefined);
      client.close();
      return { worker, pid, sent, processes, claimed: calls.map((call) => call.map(String)) };
    },
    { host: HOST, tag: TAG, manifest: PACKAGE, program: PROGRAM }
  );
  const [udp, ...reply] = got.sent.split('\n');
  assert.deepEqual(reply, [`reply hello from ${HOST}:9`, '']);
  const { uid, gid, groups } = got.worker;
  assert.deepEqual(
    got.processes.map(([hook, { ppid, ...caller }]) => [hook, caller]),
    [
      ['fetch', got.pid],
      ['websocket', got.pid],
      ['dial', got.pid],
      ['udp', Number(udp)],
    ].map(([hook, pid]) => [
      hook,
      { pid, uid, gid, user: 'worker', groups, users: 'enforce', tag: TAG },
    ])
  );
  assert.deepEqual(got.processes[0].slice(2), [got.pid, true]);
  assert.equal(got.processes[1][2], got.pid);
  assert.deepEqual(got.claimed, [['websocket', 'undefined', 'undefined']]);
});
