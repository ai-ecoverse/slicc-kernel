import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage } from './kernel.mjs';

const FILES = 400;
const LOST_MS = 10_000;
const PYTHON = `
import os
for i in range(${FILES}):
    fd = os.open('/tmp/f%d' % i, os.O_RDWR | os.O_CREAT, 0o644)
    os.write(fd, b'a' * 100)
    os.fsync(fd)
    os.write(fd, b'b' * 3000)
    os.close(fd)
print(sum(os.stat('/tmp/f%d' % i).st_size for i in range(${FILES})))
`;

const chrome = await launch(['--js-flags=--expose-gc']);
after(() => chrome.close());

test('Chrome loses no open of the kernel when it collects garbage during each one (Chromium 598654578)', async (t) => {
  const options = { users: 'enforce', holdFiles: true, worker: '/collect-on-open-worker.js' };
  const { page } = await booted(chrome, t, options);
  await installPackage(page, 'wasix-python', { skip: /libpython[^/]*\.a$/ });
  const got = await page.evaluate(
    async (script, ms) => {
      const channel = new BroadcastChannel('collect-on-open');
      const heard = Promise.withResolvers();
      let last;
      channel.onmessage = ({ data }) => {
        last = data;
        if (data.lost.length > 0) heard.resolve({ lost: data.lost });
      };
      const timer = setInterval(() => channel.postMessage({ ask: ms }), 500);
      const ran = window.kernel.run(['python3', '-c', script], { cwd: '/' });
      const ended = await Promise.race([ran, heard.promise]);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      clearInterval(timer);
      channel.close();
      return { ...ended, opens: last?.opens };
    },
    PYTHON,
    LOST_MS
  );
  assert.equal(got.lost, undefined, `never answered: ${got.lost}`);
  assert.deepEqual([got.status, got.stdout, got.stderr], [0, `${FILES * 3100}\n`, '']);
  t.diagnostic(`opens: ${JSON.stringify(got.opens)}`);
  assert.ok(got.opens.files >= FILES, 'files');
  assert.ok(got.opens['free space'] >= FILES / 2, 'free space');
  assert.ok(got.opens['kept while open'] >= 1, 'kept while open');
});

test('this Chrome still loses an open whose file handle nothing uses any more (Chromium 598654578)', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const { lostAt } = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/ordinary-open-worker.js', { type: 'module' });
        worker.onmessage = ({ data }) => {
          worker.terminate();
          resolve(data);
        };
        worker.onerror = (event) => reject(new Error(event.message));
        worker.postMessage({ times: 1500, ms: 3000 });
      })
  );
  t.diagnostic(
    lostAt
      ? `lost open ${lostAt}`
      : 'no open was lost in 1500: Chrome may have fixed Chromium 598654578, and then src/fs/open-access.ts can go'
  );
});
