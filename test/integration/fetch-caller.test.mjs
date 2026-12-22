import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TAG = 'synthetic-tag';
const URL_ = 'http://requests.test/plain';
const PLACEHOLDER = 'dummy_placeholder_0123456789abcdef';
const CLAIMED = { pid: 1, ppid: 0, uid: 0, gid: 0, groups: [0], users: 'enforce' };
const TIMEOUT = { timeout: 120_000 };

const JS = `export default async function main(ctx) {
  const said = [];
  for (const token of ctx.argv.slice(1)) {
    const headers = token === '-' ? {} : { authorization: 'Bearer ' + token };
    said.push(await ctx.fetch('${URL_}', { headers }).then(
      async (r) => r.status + ' ' + (await r.text()),
      (err) => err.cause?.code ?? err.code ?? err.message
    ));
  }
  await ctx.write(1, JSON.stringify({ pid: ctx.pid, said }));
}`;

function answer(text) {
  return {
    status: 200,
    statusText: 'OK',
    headers: [['content-type', 'text/plain']],
    body: (async function* () {
      yield new TextEncoder().encode(text);
    })(),
    cancel: async () => {},
  };
}

async function booted(t, options = {}) {
  const calls = [];
  const transport = {
    traits: { manualRedirects: true, encodedBodies: false, maxRequestBody: 1024 },
    fetch: async (request, ...more) => {
      calls.push({ request, more });
      return answer('delivered');
    },
  };
  const kernel = await createNodeKernel({ network: { transport }, ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-curl']) {
    const base = new URL(`${name}/`, modules);
    const entries = await readdir(base, { recursive: true, withFileTypes: true });
    for (const entry of entries.filter((e) => e.isFile())) {
      const file = join(entry.parentPath, entry.name);
      const at = relative(fileURLToPath(base), file);
      await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${at}`, await readFile(file));
    }
  }
  await kernel.writeFile(
    '/node_modules/asker/package.json',
    JSON.stringify({ slicc: { commands: { asker: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/asker/main.mjs', JS);
  await kernel.users.add({ name: 'worker' });
  const { uid, gid, groups } = (await kernel.users.list()).find(({ name }) => name === 'worker');
  const client = await attachKernel(await kernel.connect({ user: 'worker', tag: TAG }));
  t.after(() => client.close());
  const run = async (...argv) => {
    const r = await client.run(argv, { cwd: '/tmp' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const curl = async (...args) => {
    const line = `curl -s ${args.join(' ')} ${URL_} > /tmp/said & echo $!; wait $!; read -r said < /tmp/said; echo "$said"`;
    const [pid, ...said] = (await run('bash', '-c', line)).trim().split('\n');
    return { pid: Number(pid), said: said.join('\n') };
  };
  const ask = async (...tokens) => JSON.parse(await run('asker', ...tokens));
  const who = { uid, gid, user: 'worker', groups, users: 'enforce', tag: TAG };
  return { kernel, client, calls, ask, curl, who };
}

const without = ({ ppid, ...caller }) => caller;

test(
  "transport.fetch gets the calling process beside the owner, and the proxy's connector marked as such, without a stamp",
  TIMEOUT,
  async (t) => {
    const { client, calls, ask, curl, who } = await booted(t);
    const js = await ask('-');
    assert.deepEqual(js.said, ['200 delivered']);
    const tool = await curl();
    assert.equal(tool.said, 'delivered');
    const [direct, proxied] = calls.splice(0);
    assert.deepEqual(direct.more.slice(0, 2), [js.pid, undefined]);
    assert.deepEqual(without(direct.more[2]), { pid: js.pid, ...who });
    assert.equal(proxied.more[1], undefined);
    assert.deepEqual(without(proxied.more[2]), { pid: tool.pid, ...who, via: 'proxy' });
    for (const { request } of [direct, proxied]) {
      const sent = JSON.stringify([request.url, request.headers]);
      assert.doesNotMatch(sent, /worker|synthetic-tag/);
    }

    const { signal } = new AbortController();
    const request = { url: URL_, method: 'GET', headers: [], signal };
    await (await client.transport.fetch(request, 1, CLAIMED, CLAIMED)).cancel();
    assert.deepEqual(calls[0].more, [undefined, undefined]);
  }
);

test(
  'a caller is no stamp: without sealed.fetch a placeholder is still refused, and with it the hook gets the stamp as before',
  TIMEOUT,
  async (t) => {
    const header = `-H 'authorization: Bearer ${PLACEHOLDER}'`;
    const plain = await booted(t);
    await plain.kernel.sealed.setPlaceholders([PLACEHOLDER]);
    assert.deepEqual((await plain.ask(PLACEHOLDER)).said, ['EACCES']);
    assert.match((await plain.curl(header)).said, /refused: this request has a sealed placeholder/);
    assert.deepEqual(plain.calls, []);

    const asked = [];
    const sealed = await booted(t, {
      sealed: {
        request: async () => assert.fail('no vault request'),
        fetch: async ({ caller }) => {
          asked.push(caller);
          return answer('filled');
        },
      },
    });
    await sealed.kernel.sealed.setPlaceholders([PLACEHOLDER]);
    const js = await sealed.ask(PLACEHOLDER, '-');
    assert.deepEqual(js.said, ['200 filled', '200 delivered']);
    const filled = await sealed.curl(header);
    assert.equal(filled.said, 'filled');
    assert.deepEqual(asked.map(without), [
      { pid: js.pid, ...sealed.who },
      { pid: filled.pid, ...sealed.who },
    ]);
    assert.equal(sealed.calls.length, 1);
    const [, stamp, caller] = sealed.calls[0].more;
    assert.deepEqual(
      [without(stamp), without(caller)],
      Array(2).fill({ pid: js.pid, ...sealed.who })
    );
  }
);
