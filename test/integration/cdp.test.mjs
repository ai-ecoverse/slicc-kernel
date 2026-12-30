import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted, installPackage } from './kernel.mjs';

const ANSWER_MS = 5000;

const port = await new Promise((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const chrome = await launch([`--remote-debugging-port=${port}`]);
after(() => chrome.close());
const browser = await debuggerUrl(`http://127.0.0.1:${port}/json/version`);

async function debuggerUrl(url) {
  const end = Date.now() + ANSWER_MS;
  for (;;) {
    let got;
    try {
      const answer = await fetch(url, { signal: AbortSignal.timeout(ANSWER_MS) });
      const text = await answer.text();
      got = `${answer.status} ${JSON.stringify(text)}`;
      const { webSocketDebuggerUrl } = JSON.parse(text);
      if (webSocketDebuggerUrl) return webSocketDebuggerUrl;
    } catch (err) {
      got ??= String(err.cause ?? err);
    }
    if (Date.now() > end)
      throw new Error(`Chrome gave no whole answer at ${url}, the last: ${got}`);
    await sleep(50);
  }
}

function relay(page, opened = []) {
  const sockets = new Map();
  const deliver = (...args) =>
    page.evaluate((id, m, closed) => window.cdpIn(id, m, closed), ...args).catch(() => false);
  page.expose('cdpOut', ({ id, open, m, close }) => {
    if (open) {
      opened.push(open);
      const ws = new WebSocket(browser);
      const queued = [];
      ws.onopen = () => {
        for (const text of queued.splice(0)) ws.send(text);
      };
      ws.onmessage = ({ data }) => void deliver(id, data);
      ws.onclose = () => void deliver(id, null, 'the browser closed');
      sockets.set(id, { ws, queued });
    } else if (m !== undefined) {
      const { ws, queued } = sockets.get(id);
      if (ws.readyState === WebSocket.OPEN) ws.send(m);
      else queued.push(m);
    } else if (close) {
      sockets.get(id)?.ws.close();
      sockets.delete(id);
    }
  });
  return sockets;
}

test('a WASI guest drives the harness browser through the CDP facade', async (t) => {
  const { page, run } = await booted(chrome, t, { cdp: true });
  const opened = [];
  const sockets = relay(page, opened);
  await installPackage(page, 'wasix-python');
  const client = await readFile(new URL('fixtures/cdp/client.py', import.meta.url), 'utf8');
  assert.equal((await run(['bash', '-c', 'cat > /home/client.py'], { stdin: client })).status, 0);

  const target = new URL('/fixtures/cdp/page.html', chrome.url).href;
  const r = await run(['python3', '/home/client.py', 'drive', target], {
    cwd: '/home',
    tag: 'slicc-taint:page',
  });
  assert.equal(r.stderr, '');
  assert.match(
    r.stdout,
    /^targets [1-9]\d*\nnavigated True False\nscreenshot 89504e470d0a1a0a\ndone\n$/
  );
  assert.equal(sockets.size, 0);
  assert.ok(opened.length > 0);
  for (const { stamp } of opened) {
    assert.equal(stamp.tag, 'slicc-taint:page');
    assert.equal(stamp.uid, 0);
    assert.ok(stamp.pid > 0);
  }
  assert.deepEqual(page.errors, []);
});

test('a host that closes with a reason right after the first command gives the guest 1011 and that reason, every time', async (t) => {
  const { page, run } = await booted(chrome, t, { cdp: true });
  const reason =
    'another page took over the local proxy’s browser connection (superseded-by-new-cdp-client)';
  await page.expose('cdpOut', ({ id, m }) => {
    if (m === undefined) return;
    void page.evaluate((i, r) => window.cdpIn(i, null, r), id, reason).catch(() => false);
  });
  await installPackage(page, 'wasix-python');
  const client = await readFile(new URL('fixtures/cdp/client.py', import.meta.url), 'utf8');
  assert.equal((await run(['bash', '-c', 'cat > /home/client.py'], { stdin: client })).status, 0);

  const r = await run(['python3', '/home/client.py', 'closes', '50'], { cwd: '/home' });
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, `closed 1011 ${reason}\n`.repeat(50));
  assert.deepEqual(page.errors, []);
});

test('the page cannot dial the CDP facade, by port or through loopbackFetch', async (t) => {
  const { page } = await booted(chrome, t, { cdp: true });
  const refused = await page.evaluate(async () => {
    const dial = await window.kernel.dial({ port: 9222 }).then(
      () => 'open',
      (e) => `${e.code}: ${e.message}`
    );
    const fetched = await window.kernel
      .loopbackFetch('http://127.0.0.1/json/version', { port: 9222 })
      .then(
        (r) => r.status,
        (e) => e.code
      );
    return { dial, fetched };
  });
  assert.deepEqual(refused, {
    dial: 'ECONNREFUSED: ECONNREFUSED: port 9222 only takes connections from inside the kernel',
    fetched: 'ECONNREFUSED',
  });
});
