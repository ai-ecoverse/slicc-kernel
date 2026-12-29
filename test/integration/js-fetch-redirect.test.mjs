import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createNodeKernel, fetchTransport, nodeTransport } from '../../dist/node.js';

const PACKAGE = JSON.stringify({
  name: 'redirecting',
  slicc: { commands: { redirecting: { abi: 'js', module: 'main.mjs' } } },
});

const PROGRAM = `const shown = async (r) => ({
  type: r.type, status: r.status, ok: r.ok, redirected: r.redirected, url: r.url,
  location: r.headers.get('location'), body: await r.text(),
});
const failed = (err) => ({ name: err.name, message: err.message, code: err.cause?.code, cause: err.cause?.message });
export default async function main(ctx) {
  const [url, redirect, loopback] = ctx.argv.slice(1);
  let target = url;
  if (loopback) {
    const listener = await ctx.net.listen({ port: 0 });
    target = 'http://127.0.0.1:' + listener.port + '/';
    listener.accept().then(async (c) => {
      const w = c.writable.getWriter();
      await w.write(new TextEncoder().encode('HTTP/1.1 302 Found\\r\\nLocation: ' + url + '\\r\\nContent-Length: 0\\r\\n\\r\\n'));
      await w.close();
      await c.close();
      await listener.close();
    });
  }
  const init = { headers: { 'xi-api-key': 'dummy' }, ...(redirect === 'default' ? {} : { redirect }) };
  await ctx.write(1, JSON.stringify(await ctx.fetch(target, init).then(shown, failed)));
}
`;

const TRAITS = { manualRedirects: false, encodedBodies: false, maxRequestBody: 1024 };

async function listen(t, answer) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ url: req.url, key: req.headers['xi-api-key'] });
    answer(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { hits, port: server.address().port };
}

async function twoHosts(t, host) {
  const second = await listen(t, (_req, res) => res.end('second'));
  const target = `http://${host}:${second.port}/final`;
  const first = await listen(t, (req, res) => {
    if (req.url === '/hop') res.writeHead(302, { location: target }).end();
    else res.end('first');
  });
  return { first, second, target, origin: `http://host.slicc.internal:${first.port}` };
}

async function programOn(t, transport) {
  const kernel = await createNodeKernel({ users: 'off', network: { transport } });
  t.after(() => kernel.terminate());
  await kernel.writeFile('/node_modules/redirecting/package.json', PACKAGE);
  await kernel.writeFile('/node_modules/redirecting/main.mjs', PROGRAM);
  return async (...args) => {
    const { status, stdout, stderr } = await kernel.run(['redirecting', ...args], { cwd: '/' });
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
  };
}

function recorded(traits, respond) {
  const seen = [];
  return {
    seen,
    transport: {
      traits: { ...TRAITS, ...traits },
      fetch: async (request) => {
        seen.push(request);
        return {
          status: 200,
          statusText: 'OK',
          headers: [],
          body: (async function* () {})(),
          cancel: async () => undefined,
          ...respond?.(request),
        };
      },
    },
  };
}

const FOLLOWERS = {
  'fetchTransport, which follows': () => [fetchTransport(), '127.0.0.1'],
  'nodeTransport, which is manual': () => [
    nodeTransport({ hostLoopback: true }),
    'host.slicc.internal',
  ],
};

for (const [name, make] of Object.entries(FOLLOWERS)) {
  const setUp = async (t) => {
    const [transport, host] = make();
    const hosts = await twoHosts(t, host);
    return { ...hosts, run: await programOn(t, transport) };
  };

  test(`redirect: 'error' over ${name} fails and sends nothing to the second host`, {
    timeout: 30000,
  }, async (t) => {
    const { run, origin, first, second } = await setUp(t);
    const failure = await run(`${origin}/hop`, 'error');
    assert.equal(failure.name, 'TypeError');
    assert.equal(failure.message, 'fetch failed');
    assert.equal(first.hits.length, 1);
    assert.deepEqual(second.hits, []);
    const plain = await run(`${origin}/plain`, 'error');
    assert.deepEqual([plain.status, plain.body], [200, 'first']);
  });

  test(`redirect: 'follow' over ${name} is the default and follows`, {
    timeout: 30000,
  }, async (t) => {
    const { run, origin, second } = await setUp(t);
    for (const mode of ['default', 'follow']) {
      const answer = await run(`${origin}/hop`, mode);
      assert.deepEqual([answer.status, answer.redirected, answer.body], [200, true, 'second']);
    }
    assert.deepEqual(second.hits, [
      { url: '/final', key: 'dummy' },
      { url: '/final', key: 'dummy' },
    ]);
  });
}

test("redirect: 'manual' over nodeTransport hands over the 302 and sends nothing on", {
  timeout: 30000,
}, async (t) => {
  const { origin, second, target } = await twoHosts(t, 'host.slicc.internal');
  const run = await programOn(t, nodeTransport({ hostLoopback: true }));
  const answer = await run(`${origin}/hop`, 'manual');
  assert.deepEqual([answer.status, answer.location, answer.redirected], [302, target, false]);
  assert.deepEqual(second.hits, []);
});

test("redirect: 'manual' over a transport that takes a policy but follows is ENOTSUP before anything is sent", {
  timeout: 30000,
}, async (t) => {
  const { origin, first, second } = await twoHosts(t, '127.0.0.1');
  const run = await programOn(t, fetchTransport());
  const failure = await run(`${origin}/hop`, 'manual');
  assert.equal(failure.code, 'ENOTSUP');
  assert.match(failure.cause, /redirect: manual/);
  assert.deepEqual([first.hits, second.hits], [[], []]);
});

test("the kernel's own loopback stops at a redirect whatever the transport can do", {
  timeout: 30000,
}, async (t) => {
  const { seen, transport } = recorded({});
  const run = await programOn(t, transport);
  const failure = await run('https://second.test/', 'error', 'loopback');
  assert.equal(failure.cause, 'unexpected redirect');
  const answer = await run('https://second.test/', 'manual', 'loopback');
  assert.deepEqual([answer.status, answer.location], [302, 'https://second.test/']);
  assert.equal(seen.length, 0);
  assert.equal((await run('https://second.test/', 'follow', 'loopback')).status, 200);
  assert.deepEqual(
    seen.map((r) => [r.url, r.redirect]),
    [['https://second.test/', undefined]]
  );
});

test('a transport without redirectPolicy is not asked for error or manual', {
  timeout: 30000,
}, async (t) => {
  const { seen, transport } = recorded({});
  const run = await programOn(t, transport);
  for (const mode of ['error', 'manual']) {
    const failure = await run('https://first.test/', mode);
    assert.equal(failure.code, 'ENOTSUP');
    assert.match(failure.cause, new RegExp(`redirect: ${mode}`));
  }
  assert.equal(seen.length, 0);
  assert.equal((await run('https://first.test/', 'follow')).status, 200);
  assert.equal(seen.length, 1);
});

test('a transport that only reports the hops it followed is not asked for error, and still replays a hop for manual', {
  timeout: 30000,
}, async (t) => {
  const { seen, transport } = recorded({ redirectHops: true }, () => FOLLOWED.redirects);
  const run = await programOn(t, transport);
  assert.equal((await run('https://first.test/', 'error')).code, 'ENOTSUP');
  assert.equal(seen.length, 0);
  const answer = await run('https://first.test/', 'manual');
  assert.deepEqual([answer.status, answer.location], [302, 'https://second.test/']);
});

test('a transport that hands redirects over takes both without a policy', {
  timeout: 30000,
}, async (t) => {
  const { seen, transport } = recorded({ manualRedirects: true }, () => ({
    status: 307,
    headers: [['Location', 'https://second.test/']],
  }));
  const run = await programOn(t, transport);
  assert.equal((await run('https://first.test/', 'error')).cause, 'unexpected redirect');
  assert.equal((await run('https://first.test/', 'manual')).location, 'https://second.test/');
  assert.deepEqual(
    seen.map((r) => [r.url, 'redirect' in r]),
    [
      ['https://first.test/', false],
      ['https://first.test/', false],
    ]
  );
});

test('a transport that takes a policy gets it for error only', { timeout: 30000 }, async (t) => {
  const { seen, transport } = recorded({ redirectPolicy: true });
  const run = await programOn(t, transport);
  for (const mode of ['error', 'manual', 'follow']) await run('https://first.test/', mode);
  assert.deepEqual(
    seen.map((r) => r.redirect),
    ['error', undefined]
  );
});

test('a transport that takes a policy and reports hops gets error, and replays a hop for manual', {
  timeout: 30000,
}, async (t) => {
  const { seen, transport } = recorded({ redirectPolicy: true, redirectHops: true }, (request) =>
    request.redirect ? {} : FOLLOWED.redirects
  );
  const run = await programOn(t, transport);
  assert.equal((await run('https://first.test/', 'error')).status, 200);
  assert.equal((await run('https://first.test/', 'manual')).status, 302);
  assert.deepEqual(
    seen.map((r) => r.redirect),
    ['error', undefined]
  );
});

const FOLLOWED = {
  redirected: { url: 'https://second.test/', redirected: true },
  redirects: {
    redirects: [
      {
        status: 302,
        url: 'https://first.test/',
        headers: [['location', 'https://second.test/']],
      },
    ],
  },
};

for (const [field, followed] of Object.entries(FOLLOWED)) {
  test(`an answer that reports a followed redirect in ${field} is an error, and is dropped`, {
    timeout: 30000,
  }, async (t) => {
    let cancelled = 0;
    const { transport } = recorded({ redirectPolicy: true }, () => ({
      ...followed,
      cancel: async () => {
        cancelled++;
      },
    }));
    const run = await programOn(t, transport);
    const failure = await run('https://first.test/', 'error');
    assert.equal(failure.message, 'fetch failed');
    assert.equal(failure.code, 'EPROTO');
    assert.equal(cancelled, 1);
  });
}

test('an opaque redirect is an error for error', { timeout: 30000 }, async (t) => {
  const { transport } = recorded({ redirectPolicy: true }, () => ({
    status: 0,
    opaqueRedirect: true,
  }));
  const run = await programOn(t, transport);
  assert.equal((await run('https://first.test/', 'error')).cause, 'unexpected redirect');
});
