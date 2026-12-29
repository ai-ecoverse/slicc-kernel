import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const PROGRAM = `const shown = async (r) => ({
  type: r.type, status: r.status, statusText: r.statusText, ok: r.ok, redirected: r.redirected,
  url: r.url, headers: [...r.headers], body: await r.text(),
});
export default async function main(ctx) {
  const [url, redirect] = ctx.argv.slice(1);
  const init = { headers: { 'xi-api-key': 'dummy' }, redirect };
  const line = await ctx.fetch(url, init).then(shown, (err) => ({ name: err.name, message: err.message, code: err.cause?.code }));
  await ctx.write(1, JSON.stringify(line));
}
`;

async function listen(t, answer) {
  const hits = [];
  const server = createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    hits.push({ url: req.url, key: req.headers['xi-api-key'] });
    return answer(req, res, cors);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { hits, origin: `http://127.0.0.1:${server.address().port}` };
}

test("in Chrome, a program's redirect: 'error' and 'manual' stop at the first host as the page's fetch does, and 'follow' goes on", async (t) => {
  const second = await listen(t, (_req, res, cors) => res.writeHead(200, cors).end('second'));
  const first = await listen(t, (_req, res, cors) =>
    res.writeHead(302, { ...cors, location: `${second.origin}/final` }).end()
  );
  const url = `${first.origin.replace('127.0.0.1', 'host.slicc.internal')}/hop`;
  const kernel = await booted(chrome, t);
  await kernel.page.evaluate(async (program) => {
    const pkg = {
      name: 'redirecting',
      slicc: { commands: { redirecting: { abi: 'js', module: 'main.mjs' } } },
    };
    await window.opfs.write('node_modules/redirecting/package.json', JSON.stringify(pkg));
    await window.opfs.write('node_modules/redirecting/main.mjs', program);
  }, PROGRAM);
  const run = async (mode) => {
    const { status, stdout, stderr } = await kernel.run(['redirecting', url, mode], { cwd: '/' });
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
  };
  const native = await kernel.page.evaluate(async (target) => {
    const r = await fetch(target, { redirect: 'manual' });
    return {
      type: r.type,
      status: r.status,
      statusText: r.statusText,
      ok: r.ok,
      redirected: r.redirected,
      headers: [...r.headers],
      body: await r.text(),
    };
  }, `${first.origin}/hop`);
  const { url: shownUrl, ...manual } = await run('manual');
  assert.equal(manual.type, 'opaqueredirect');
  assert.deepEqual(manual, native);
  assert.equal(shownUrl, url);
  const failure = await run('error');
  assert.deepEqual([failure.name, failure.message], ['TypeError', 'fetch failed']);
  assert.notEqual(failure.code, 'ENOTSUP');
  assert.equal(first.hits.length, 3);
  assert.deepEqual(second.hits, []);
  const followed = await run('follow');
  assert.deepEqual([followed.status, followed.redirected, followed.body], [200, true, 'second']);
  assert.deepEqual(second.hits, [{ url: '/final', key: 'dummy' }]);
});
